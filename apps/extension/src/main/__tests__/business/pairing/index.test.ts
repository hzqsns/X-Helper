import { describe, expect, it } from 'vitest';
import type {
  AuthRequestToken,
  AuthorityLedgerRecord,
  PairingCapability,
  PairingGrant,
} from '@xh/contracts';
import { DEFAULT_NEW_PAIRING_CAPABILITIES, createPairing } from '../../../business/pairing';
import { createSharedCoreRpcClient } from '../../../core/native-messaging/core-rpc-client';
import { createMemoryExtensionDbBackend } from '../../../../../../../tests/fixtures/memory';
import { createExtensionIdbProvider } from '../../../core/storage/repositories';

function makeLedger(partitionId: string): AuthorityLedgerRecord {
  return {
    partitionId,
    displayHandle: 'mori',
    displayName: '@mori',
    stableAccountId: '88001',
    mode: 'EXT_IDB',
    authorityEpoch: 1,
    activeMigrationId: null,
    migrationPhase: 'IDLE',
    footprintState: 'off',
    dailyDigestEnabled: true,
    clearEpoch: 1,
    footprintMutationRev: 0,
    updatedAtMs: 100,
  };
}

describe('Extension pairing capabilities & persistent recall sub-scope grant (F05 review alignment)', () => {
  it('requests explicit base capabilities (including manage_settings) on new pairings without auto-granting recall, persists grantRecall authRev, and reloads after restart', async () => {
    const backend = createMemoryExtensionDbBackend();
    const extIdb = createExtensionIdbProvider(backend);
    const partId = 'part_01mori';
    await extIdb.ensurePartition({ partitionId: partId, displayHandle: 'mori', nowMs: 100 });

    const persistedTokens = new Map<string, AuthRequestToken>();
    const sentFrames: { op: string; payload: unknown; auth?: AuthRequestToken }[] = [];
    let currentServerGrant: PairingGrant = {
      pairingId: 'pair_mori_01',
      profileLabel: 'Daily Chrome',
      partitionId: partId,
      stableAccountId: '88001',
      displayHandle: 'mori',
      sessionEpoch: 1,
      authRev: 1,
      capabilities: [...DEFAULT_NEW_PAIRING_CAPABILITIES],
      recallManagementGranted: false,
      createdAtMs: 100,
      revokedAtMs: null,
    };

    const sharedRpc = createSharedCoreRpcClient({
      connectNative: () => {
        const listeners = new Set<(msg: unknown) => void>();
        return {
          postMessage(raw: unknown) {
            const frame = raw as { reqId: string; op: string; payload: unknown; auth?: AuthRequestToken };
            sentFrames.push({ op: frame.op, payload: frame.payload, auth: frame.auth });
            queueMicrotask(() => {
              if (frame.op === 'core.pairProfile') {
                const p = frame.payload as { capabilities?: readonly PairingCapability[] };
                currentServerGrant = {
                  ...currentServerGrant,
                  capabilities: [...(p.capabilities ?? [])],
                  recallManagementGranted: false,
                  authRev: 1,
                };
                for (const fn of listeners) {
                  fn({
                    reqId: frame.reqId,
                    ok: true,
                    data: { grant: currentServerGrant, ledger: makeLedger(partId) },
                  });
                }
                return;
              }
              if (frame.op === 'pairing.grantRecall') {
                if (
                  !frame.auth ||
                  frame.auth.authRev !== currentServerGrant.authRev ||
                  !currentServerGrant.capabilities.includes('manage_settings')
                ) {
                  for (const fn of listeners) {
                    fn({
                      reqId: frame.reqId,
                      ok: false,
                      code: 'FORBIDDEN',
                      error: '缺少 read_search 或 manage_settings 基础权限，请在桌面配对管理中检查权限',
                    });
                  }
                  return;
                }
                currentServerGrant = {
                  ...currentServerGrant,
                  authRev: currentServerGrant.authRev + 1,
                  recallManagementGranted: true,
                };
                const token: AuthRequestToken = {
                  pairingId: currentServerGrant.pairingId,
                  partitionId: partId,
                  sessionEpoch: 1,
                  authRev: currentServerGrant.authRev,
                };
                for (const fn of listeners) {
                  fn({ reqId: frame.reqId, ok: true, data: { ok: true, grant: currentServerGrant, token } });
                }
                return;
              }
              if (frame.op === 'core.getAuthorityState') {
                if (!frame.auth || frame.auth.authRev !== currentServerGrant.authRev) {
                  for (const fn of listeners) {
                    fn({ reqId: frame.reqId, ok: false, code: 'FORBIDDEN', error: 'stale authRev' });
                  }
                  return;
                }
                for (const fn of listeners) {
                  fn({
                    reqId: frame.reqId,
                    ok: true,
                    data: {
                      ledger: makeLedger(partId),
                      recallSupported: true,
                      hasRecallState: false,
                      grant: {
                        capabilities: currentServerGrant.capabilities,
                        recallManagementGranted: Boolean(currentServerGrant.recallManagementGranted),
                        authRev: currentServerGrant.authRev,
                      },
                    },
                  });
                }
              }
            });
          },
          disconnect() {},
          onMessage(fn) {
            listeners.add(fn);
          },
          onDisconnect() {},
        };
      },
    });

    const pairing1 = createPairing(
      {
        extIdb,
        sharedRpc,
        loadPairingAuth: async id => persistedTokens.get(id) ?? null,
        savePairingAuth: async (id, token) => {
          persistedTokens.set(id, token);
        },
      },
      new Map(),
    );

    // 1. New pairing explicitly requests ONLY the 5 disclosed capabilities (original 4 + manage_settings, NO write_footprints!)
    const paired = await pairing1.pairWithSharedCore({
      profileLabel: 'Daily Chrome',
      incomingHandle: 'mori',
      requestedPartitionId: partId,
    });
    expect(paired.ok).toBe(true);
    expect(sentFrames[0]?.op).toBe('core.pairProfile');
    const requestedCaps = (sentFrames[0]?.payload as { capabilities: string[] }).capabilities;
    expect(requestedCaps).toEqual([
      'send_ref_card',
      'read_search',
      'write_bookmarks',
      'manage_settings',
      'import_delete',
    ]);
    expect(requestedCaps).not.toContain('write_footprints');
    expect(persistedTokens.get(partId)?.authRev).toBe(1);

    const beforeGrant = await pairing1.inspectPairingRecallAccess(partId);
    expect(beforeGrant.hasManageSettings).toBe(true);
    expect(beforeGrant.recallManagementGranted).toBe(false);

    // 2. Request recall sub-scope while still in EXT_IDB -> increments authRev to 2 and persists to storage
    const granted = await pairing1.requestRecallGrant(partId);
    expect(granted.ok).toBe(true);
    expect(persistedTokens.get(partId)?.authRev).toBe(2);

    // 3. Simulate Service Worker restart (brand-new empty in-memory authTokens map) -> reads persisted authRev=2!
    const restartedPairing = createPairing(
      {
        extIdb,
        sharedRpc,
        loadPairingAuth: async id => persistedTokens.get(id) ?? null,
        savePairingAuth: async (id, token) => {
          persistedTokens.set(id, token);
        },
      },
      new Map(),
    );
    const afterRestart = await restartedPairing.inspectPairingRecallAccess(partId);
    expect(afterRestart).toMatchObject({
      paired: true,
      reachable: true,
      recallSupported: true,
      hasManageSettings: true,
      recallManagementGranted: true,
      authRev: 2,
    });

    // 4. Legacy pairing lacking `manage_settings` is never auto-escalated and fails closed on grantRecall
    const legacyPart = 'part_02legacy';
    currentServerGrant = {
      pairingId: 'pair_legacy_02',
      profileLabel: 'Old Chrome',
      partitionId: legacyPart,
      stableAccountId: null,
      displayHandle: 'alice',
      sessionEpoch: 1,
      authRev: 5, // High authRev must NEVER be treated as recallManagementGranted!
      capabilities: ['send_ref_card', 'read_search', 'write_bookmarks', 'import_delete'],
      recallManagementGranted: false,
      createdAtMs: 50,
      revokedAtMs: null,
    };
    persistedTokens.set(legacyPart, {
      pairingId: 'pair_legacy_02',
      partitionId: legacyPart,
      sessionEpoch: 1,
      authRev: 5,
    });

    const legacyAccess = await restartedPairing.inspectPairingRecallAccess(legacyPart);
    expect(legacyAccess.hasManageSettings).toBe(false);
    expect(legacyAccess.recallManagementGranted).toBe(false);

    const legacyGrantAttempt = await restartedPairing.requestRecallGrant(legacyPart);
    expect(legacyGrantAttempt).toEqual({
      ok: false,
      code: 'FORBIDDEN',
      error: '请在桌面配对管理中检查权限',
    });
    expect(persistedTokens.get(legacyPart)?.authRev).toBe(5);

    // Cold-cache legacy pairing (without prior inspectPairingRecallAccess) also normalizes to exact permission prompt
    const coldLegacyPairing = createPairing(
      {
        extIdb,
        sharedRpc,
        loadPairingAuth: async id => persistedTokens.get(id) ?? null,
        savePairingAuth: async (id, token) => {
          persistedTokens.set(id, token);
        },
      },
      new Map(),
    );
    const coldLegacyAttempt = await coldLegacyPairing.requestRecallGrant(legacyPart);
    expect(coldLegacyAttempt).toEqual({
      ok: false,
      code: 'FORBIDDEN',
      error: '请在桌面配对管理中检查权限',
    });

    sharedRpc.disconnectNow();
  });
});
