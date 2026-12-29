import type { PairingCapability, PairingGrant, AuthRequestToken } from '@xh/contracts';

/**
 * Verifies `(pairingId, partitionId, sessionEpoch, authRev)` and required action capability (`DATA-AND-CONTRACTS.md §3`).
 */
export function verifyPairingAccess(
  grants: readonly PairingGrant[],
  token: AuthRequestToken,
  requiredCapability: PairingCapability,
): { ok: true; grant: PairingGrant } | { ok: false; code: 'UNPAIRED' | 'FORBIDDEN'; error: string } {
  const grant = grants.find(g => g.pairingId === token.pairingId);
  if (!grant || grant.revokedAtMs !== null) {
    return { ok: false, code: 'UNPAIRED', error: '该浏览器配置尚未配对或已被撤销授权' };
  }
  if (
    grant.partitionId !== token.partitionId ||
    grant.sessionEpoch !== token.sessionEpoch ||
    grant.authRev !== token.authRev
  ) {
    return { ok: false, code: 'FORBIDDEN', error: '分区会话或授权版本已失效，请重新握手对账' };
  }
  if (!grant.capabilities.includes(requiredCapability)) {
    return {
      ok: false,
      code: 'FORBIDDEN',
      error: `当前配对未授予 ${requiredCapability} 权限`,
    };
  }
  return { ok: true, grant };
}

