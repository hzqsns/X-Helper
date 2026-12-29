import type { AuthorityLedgerRecord } from '@xh/contracts';

export function checkSampling(ledger: AuthorityLedgerRecord, clearEpoch: number) {
  if (ledger.footprintState !== 'active') {
    return { ok: false as const, code: 'FORBIDDEN' as const, error: '当前分区浏览足迹未处于开启采样状态' };
  }
  if (ledger.clearEpoch !== clearEpoch) {
    return { ok: false as const, code: 'EPOCH_MISMATCH' as const, error: '足迹清空纪元已变更，丢弃在途旧采样' };
  }
  return { ok: true as const };
}

export function planFootprintChange(ledger: AuthorityLedgerRecord, input: import('@xh/contracts').FootprintControlInput) {
  let { footprintState, clearEpoch, footprintMutationRev } = ledger;
  switch (input.action) {
    case 'pause': footprintState = 'paused'; break;
    case 'resume': footprintState = 'active'; break;
    case 'disable': footprintState = 'off'; footprintMutationRev++; break;
    case 'delete_one':
      if (!input.postId) return { ok: false as const, code: 'INVALID_INPUT' as const, error: '需指定 postId' };
      footprintMutationRev++;
      break;
    case 'clear_partition': clearEpoch++; footprintMutationRev++; break;
    default: return { ok: false as const, code: 'INVALID_INPUT' as const, error: '无效足迹操作' };
  }
  return { ok: true as const, settings: { footprintState, clearEpoch, footprintMutationRev } };
}
