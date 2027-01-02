import type { PairingCapability } from '@xh/contracts';
import type { PairingProposal } from '@xh/data-service';

const labels: Record<PairingCapability, string> = {
  read_search: '检索分区资料', write_bookmarks: '保存和更新收藏', import_delete: '迁移、导入与删除资料',
  write_footprints: '写入足迹', send_ref_card: '发送临时参考卡', manage_settings: '管理设置',
};

export interface RecallGrantProposalDetailInput {
  readonly pairingId: string;
  readonly profileLabel: string;
  readonly partitionId: string;
  readonly displayHandle: string;
  readonly stableAccountId: string | null;
  readonly capabilities: readonly PairingCapability[];
  readonly currentAuthRev: number;
  readonly isReissue?: boolean;
}

export function pairingDetail(proposal: PairingProposal) {
  return [
    '浏览器配置　' + proposal.profileLabel,
    'X 账号　@' + proposal.incomingHandle,
    proposal.existing ? '已有分区　@' + proposal.existing.displayHandle + ' · ' + proposal.existing.mode : '新分区',
    ...(proposal.existing && proposal.existing.displayHandle !== proposal.incomingHandle
      ? ['已核实为同一账号。确认后，现有分区将显示新账号名 @' + proposal.incomingHandle + '。'] : []),
    '分区　' + proposal.requestedPartitionId,
    '授权　' + proposal.capabilities.map(key => labels[key]).join('、'),
    '请与扩展显示的分区尾号核对。配对后仍需单独确认迁移。',
  ].join('\n');
}

export function recallGrantDetail(proposal: RecallGrantProposalDetailInput): string {
  const cleanHandle = proposal.displayHandle.replace(/^@+/, '');
  const existingCaps =
    proposal.capabilities.length > 0
      ? proposal.capabilities.map(key => labels[key]).join('、')
      : '无';
  return [
    '浏览器配置　' + proposal.profileLabel,
    'X 账号　@' + cleanHandle,
    '分区　' + proposal.partitionId,
    '现有授权　' + existingCaps,
    '申请子范围　管理「那年今日」回顾开关、今日收起与屏蔽内容（不解绑、不切换写入主库）',
    proposal.isReissue
      ? '该浏览器配置此前已获授此范围，但未收到新凭据回执。请核对浏览器配置名称与分区尾号后确认重发（旧凭据已作废）。'
      : '请与浏览器扩展显示的分区尾号核对。确认后仅更新此配对的回顾管理子范围，旧凭据立即失效。',
  ].join('\n');
}
