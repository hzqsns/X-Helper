import type {
  AuthRequestToken,
  AuthorityLedgerRecord,
  PairingCapability,
  PairingGrant,
} from '@xh/contracts';
import {
  parseAuthorityInspectionResponse,
  parseRecallGrantResponse,
} from '../../core/native-messaging/core-rpc-client';
import type { ExtensionStorageRouterOptions } from '../../core/ports';

export interface CachedGrantCapabilities {
  readonly sessionEpoch: number;
  readonly authRev: number;
  readonly capabilities: readonly PairingCapability[];
  readonly recallManagementGranted: boolean;
}

export interface PairingRecallAccessInspection {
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

/**
 * Base capabilities requested by new extension pairings:
 * the original 4 capabilities (`send_ref_card`, `read_search`, `write_bookmarks`, `import_delete`)
 * plus `manage_settings` (`recallManagementGranted` remains false and requires separate confirmation).
 */
export const DEFAULT_NEW_PAIRING_CAPABILITIES: readonly PairingCapability[] = [
  'send_ref_card',
  'read_search',
  'write_bookmarks',
  'manage_settings',
  'import_delete',
];

export function createPairing(
  { sharedRpc, loadPairingAuth, savePairingAuth }: ExtensionStorageRouterOptions,
  authTokens: Map<string, AuthRequestToken>,
) {
  const grantCache = new Map<string, CachedGrantCapabilities>();

  function setPairingAuth(token: AuthRequestToken) {
    authTokens.set(token.partitionId, token);
  }

  function getPairingAuth(partitionId: string): AuthRequestToken | null {
    return authTokens.get(partitionId) ?? null;
  }

  async function resolvePairingAuth(partitionId: string): Promise<AuthRequestToken | null> {
    if (loadPairingAuth) {
      const persisted = await loadPairingAuth(partitionId);
      if (persisted) {
        authTokens.set(partitionId, persisted);
        return persisted;
      }
      authTokens.delete(partitionId);
      grantCache.delete(partitionId);
      return null;
    }
    return authTokens.get(partitionId) ?? null;
  }

  function cacheGrant(grant: PairingGrant) {
    grantCache.set(grant.partitionId, {
      sessionEpoch: grant.sessionEpoch,
      authRev: grant.authRev,
      capabilities: [...grant.capabilities],
      recallManagementGranted: grant.recallManagementGranted === true,
    });
  }

  function getCachedGrantCapabilities(
    partitionId: string,
    token: AuthRequestToken,
  ): CachedGrantCapabilities | null {
    const cached = grantCache.get(partitionId);
    if (!cached) return null;
    if (cached.sessionEpoch !== token.sessionEpoch || cached.authRev !== token.authRev) {
      return null;
    }
    return cached;
  }

  /**
   * Pairs this Chrome Profile against Local Core (`core.pairProfile`).
   * Explicitly requests the 5 disclosed base capabilities (`DEFAULT_NEW_PAIRING_CAPABILITIES`,
   * original 4 + `manage_settings`) for new pairings so desktop displays
   * and confirms them, while `recallManagementGranted` remains separate (false).
   * Existing pairings are NEVER auto-repaired or silently escalated.
   */
  async function pairWithSharedCore(input: {
    pairingId?: string;
    profileLabel: string;
    incomingHandle: string;
    incomingStableAccountId?: string | null;
    confirmVerifiedRename?: boolean;
    explicitConfirmPartitionId?: string | null;
    requestedPartitionId?: string;
    capabilities?: readonly PairingCapability[];
    nowMs?: number;
  }): Promise<
    | { ok: true; grant: PairingGrant; ledger: AuthorityLedgerRecord; token: AuthRequestToken }
    | { ok: false; code: string; candidatePartitionId?: string; error: string }
  > {
    const capabilities = input.capabilities ?? DEFAULT_NEW_PAIRING_CAPABILITIES;
    const res = await sharedRpc.invokeRaw('core.pairProfile', {
      ...input,
      capabilities: [...capabilities],
    });
    if (!res.ok) {
      const data = (res.data ?? {}) as { candidatePartitionId?: string };
      return {
        ok: false,
        code: String(res.code ?? 'CORE_UNAVAILABLE'),
        candidatePartitionId: data.candidatePartitionId,
        error: String(res.error ?? '配对失败'),
      };
    }
    const data = res.data as { grant: PairingGrant; ledger: AuthorityLedgerRecord };
    const token: AuthRequestToken = {
      pairingId: data.grant.pairingId,
      partitionId: data.grant.partitionId,
      sessionEpoch: data.grant.sessionEpoch,
      authRev: data.grant.authRev,
    };
    setPairingAuth(token);
    cacheGrant(data.grant);
    await savePairingAuth?.(token.partitionId, token);
    return { ok: true, grant: data.grant, ledger: data.ledger, token };
  }

  /**
   * Requests the narrow `recallManagementGranted` sub-scope on an ALREADY paired partition
   * (supported in both pre-migration `EXT_IDB` and migrated `SHARED_SQLITE` stages!).
   * Requires existing `read_search` + `manage_settings`; persists the newly issued `authRev` token.
   */
  async function requestRecallGrant(partitionId: string): Promise<
    | { ok: true; grant: PairingGrant; token: AuthRequestToken }
    | { ok: false; code: string; error: string }
  > {
    const auth = await resolvePairingAuth(partitionId);
    if (!auth) {
      return {
        ok: false,
        code: 'UNPAIRED',
        error: '请先完成桌面端连接配对后再申请管理回顾',
      };
    }
    const cached = getCachedGrantCapabilities(partitionId, auth);
    if (
      cached &&
      (!cached.capabilities.includes('read_search') || !cached.capabilities.includes('manage_settings'))
    ) {
      return {
        ok: false,
        code: 'FORBIDDEN',
        error: '请在桌面配对管理中检查权限',
      };
    }

    const out = parseRecallGrantResponse(
      auth,
      await sharedRpc.invokeRaw('pairing.grantRecall', { partitionId: auth.partitionId }, auth),
    );
    if (!out.ok) {
      if (out.code === 'FORBIDDEN' && out.error.includes('请在桌面配对管理中检查权限')) {
        return {
          ok: false,
          code: 'FORBIDDEN',
          error: '请在桌面配对管理中检查权限',
        };
      }
      return out;
    }
    setPairingAuth(out.token);
    cacheGrant(out.grant);
    await savePairingAuth?.(partitionId, out.token);
    return out;
  }

  async function inspectPairingRecallAccess(
    partitionId: string,
  ): Promise<PairingRecallAccessInspection> {
    const auth = await resolvePairingAuth(partitionId);
    if (!auth) {
      return {
        paired: false,
        reachable: false,
        recallSupported: false,
        canRead: false,
        canImport: false,
        hasManageSettings: false,
        recallManagementGranted: false,
        authRev: 0,
      };
    }

    const remote = parseAuthorityInspectionResponse(
      await sharedRpc.invokeRaw('core.getAuthorityState', { partitionId }, auth),
    );
    if (remote.ok && remote.grant) {
      grantCache.set(partitionId, {
        sessionEpoch: auth.sessionEpoch,
        authRev: remote.grant.authRev,
        capabilities: [...remote.grant.capabilities],
        recallManagementGranted: remote.grant.recallManagementGranted,
      });
      const caps = remote.grant.capabilities;
      const canRead = caps.includes('read_search');
      const hasManageSettings = caps.includes('manage_settings');
      return {
        paired: true,
        reachable: true,
        recallSupported: remote.recallSupported,
        canRead,
        canImport: canRead && caps.includes('import_delete'),
        hasManageSettings,
        recallManagementGranted: canRead && hasManageSettings && remote.grant.recallManagementGranted,
        authRev: remote.grant.authRev,
        ...(remote.ledger ? { remoteAuthorityEpoch: remote.ledger.authorityEpoch } : {}),
      };
    }

    const cached = getCachedGrantCapabilities(partitionId, auth);
    if (remote.ok) {
      const caps = cached?.capabilities ?? ['read_search'];
      const canRead = caps.includes('read_search');
      const hasManageSettings = caps.includes('manage_settings');
      return {
        paired: true,
        reachable: true,
        recallSupported: remote.recallSupported,
        canRead,
        canImport: canRead && (cached ? caps.includes('import_delete') : false),
        hasManageSettings,
        recallManagementGranted: Boolean(
          canRead && hasManageSettings && cached?.recallManagementGranted,
        ),
        authRev: auth.authRev,
        ...(remote.ledger ? { remoteAuthorityEpoch: remote.ledger.authorityEpoch } : {}),
      };
    }

    // Core offline or rejected (`FORBIDDEN` / `UNPAIRED`): fall back conservatively to false for writes
    const caps = remote.code === 'FORBIDDEN' || remote.code === 'UNPAIRED' ? [] : (cached?.capabilities ?? []);
    const canRead = caps.includes('read_search');
    const hasManageSettings = caps.includes('manage_settings');
    return {
      paired: true,
      reachable: false,
      code: remote.code,
      recallSupported: false,
      canRead,
      canImport: canRead && caps.includes('import_delete'),
      hasManageSettings,
      recallManagementGranted: Boolean(
        canRead && hasManageSettings && cached?.recallManagementGranted,
      ),
      authRev: auth.authRev,
    };
  }

  return {
    setPairingAuth,
    getPairingAuth,
    resolvePairingAuth,
    getCachedGrantCapabilities,
    pairWithSharedCore,
    requestRecallGrant,
    inspectPairingRecallAccess,
  };
}
