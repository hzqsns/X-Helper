import type { PairingCapability } from '@xh/contracts';
import type { PairingProposal } from '@xh/data-service';

const labels: Record<PairingCapability, string> = {
  read_search: '检索分区资料', write_bookmarks: '保存和更新收藏', import_delete: '迁移、导入与删除资料',
  write_footprints: '写入足迹', send_ref_card: '发送临时参考卡', manage_settings: '管理设置',
};

export function pairingDetail(proposal: PairingProposal) {
  return [
    '浏览器配置　' + proposal.profileLabel,
    'X 账号　@' + proposal.incomingHandle,
    proposal.existing ? '已有分区　@' + proposal.existing.displayHandle + ' · ' + proposal.existing.mode : '新分区',
    '分区　' + proposal.requestedPartitionId,
    '授权　' + proposal.capabilities.map(key => labels[key]).join('、'),
    '请与扩展显示的分区尾号核对。配对后仍需单独确认迁移。',
  ].join('\n');
}
