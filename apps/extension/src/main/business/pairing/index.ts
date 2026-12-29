import type { AuthRequestToken, AuthorityLedgerRecord, PairingGrant } from '@xh/contracts';
import type { ExtensionStorageRouterOptions } from '../../core/ports';

export function createPairing({ sharedRpc }: ExtensionStorageRouterOptions, authTokens: Map<string, AuthRequestToken>) {
  function setPairingAuth(token: AuthRequestToken) {
    authTokens.set(token.partitionId, token);
  }

  function getPairingAuth(partitionId: string): AuthRequestToken | null {
    return authTokens.get(partitionId) ?? null;
  }

  /**
   * Pairs this Chrome Profile against Local Core (`core.pairProfile`).
   */
  async function pairWithSharedCore(input: {
    pairingId?: string;
    profileLabel: string;
    incomingHandle: string;
    incomingStableAccountId?: string | null;
    explicitConfirmPartitionId?: string | null;
    requestedPartitionId?: string;
    nowMs?: number;
  }): Promise<
    | { ok: true; grant: PairingGrant; ledger: AuthorityLedgerRecord; token: AuthRequestToken }
    | { ok: false; code: string; candidatePartitionId?: string; error: string }
  > {
    const res = await sharedRpc.invokeRaw('core.pairProfile', input);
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
    return { ok: true, grant: data.grant, ledger: data.ledger, token };
  }

  return { setPairingAuth, getPairingAuth, pairWithSharedCore };
}
