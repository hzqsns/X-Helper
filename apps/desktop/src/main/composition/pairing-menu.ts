import { dialog, type MenuItemConstructorOptions } from 'electron';
import type { LocalCoreService } from '@xh/data-service';

export function pairingMenu(getCore: () => LocalCoreService | null): MenuItemConstructorOptions[] {
  return [
    {
      label: '中止未提交的迁移…',
      click: async () => {
        const core = getCore();
        if (!core?.isReady()) return;
        const frozen = (await core.listPartitions()).filter(p => p.activeMigrationId &&
          ['FWD_COPY_VERIFY', 'REV_FREEZING'].includes(p.migrationPhase));
        const { response } = await dialog.showMessageBox({
          message: frozen.length ? '仅在原浏览器无法继续迁移时中止' : '没有未提交的迁移',
          detail: '已提交的切换不会回滚。中止后扩展须重新核实迁移状态。',
          buttons: ['取消', ...frozen.map(p => '中止 @' + p.displayHandle + ' · ' + p.partitionId.slice(-8))],
          cancelId: 0, defaultId: 0,
        });
        const target = frozen[response - 1];
        if (target?.activeMigrationId) await core.cancelUncommitted(target.partitionId, target.activeMigrationId);
      },
    },
    {
      label: '管理浏览器授权…',
      click: async () => {
        const core = getCore();
        if (!core?.isReady()) return;
        const grants = (await core.listPairings()).filter(g => !g.revokedAtMs);
        const { response } = await dialog.showMessageBox({
          message: grants.length ? '选择要撤销的授权' : '尚未配对任何浏览器',
          detail: '撤销后不会删除资料，也不会重新启用旧扩展库。需要继续独立使用时，请先从扩展回迁。',
          buttons: ['取消', ...grants.map(g => g.profileLabel + ' · @' + g.displayHandle + ' · ' + g.partitionId.slice(-8))],
          cancelId: 0, defaultId: 0,
        });
        const grant = grants[response - 1];
        if (grant && (await dialog.showMessageBox({ message: '撤销 ' + grant.profileLabel + ' 的授权？',
          buttons: ['取消', '撤销授权'], cancelId: 0, defaultId: 0 })).response === 1) {
          await core.revokePairing(grant.pairingId);
        }
      },
    },
  ];
}
