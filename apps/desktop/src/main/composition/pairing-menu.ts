import { dialog, type MenuItemConstructorOptions } from 'electron';
import type { PairingGrant } from '@xh/contracts';
import type { LocalCoreService } from '@xh/data-service';

export type PairingMenuCorePort = Pick<
  LocalCoreService,
  | 'isReady'
  | 'listPartitions'
  | 'cancelUncommitted'
  | 'listPairings'
  | 'revokePairing'
> & {
  grantRecallManagement?: (
    pairingId: string,
    options?: {
      expectedPartitionId?: string;
      expectedSessionEpoch?: number;
      expectedAuthRev?: number;
    },
  ) => Promise<{ ok: boolean }>;
  revokeRecallManagement?: (pairingId: string) => Promise<{ ok: boolean }>;
};

function canHaveRecallSubScope(grant: PairingGrant): boolean {
  return (
    grant.capabilities.includes('read_search') &&
    grant.capabilities.includes('manage_settings')
  );
}

export function pairingMenu(
  getCore: () => PairingMenuCorePort | null,
  onAuthorityMutated?: () => void,
): MenuItemConstructorOptions[] {
  return [
    {
      label: '中止未提交的迁移…',
      click: async () => {
        const core = getCore();
        if (!core?.isReady()) return;
        const frozen = (await core.listPartitions()).filter(
          p => p.activeMigrationId && ['FWD_COPY_VERIFY', 'REV_FREEZING'].includes(p.migrationPhase),
        );
        const { response } = await dialog.showMessageBox({
          message: frozen.length ? '仅在原浏览器无法继续迁移时中止' : '没有未提交的迁移',
          detail: '已提交的切换不会回滚。中止后扩展须重新核实迁移状态。',
          buttons: ['取消', ...frozen.map(p => '中止 @' + p.displayHandle + ' · ' + p.partitionId.slice(-8))],
          cancelId: 0,
          defaultId: 0,
        });
        const target = frozen[response - 1];
        if (target?.activeMigrationId) {
          await core.cancelUncommitted(target.partitionId, target.activeMigrationId);
          onAuthorityMutated?.();
        }
      },
    },
    {
      label: '管理浏览器授权…',
      click: async () => {
        const core = getCore();
        if (!core?.isReady()) return;
        const grants = (await core.listPairings()).filter(g => !g.revokedAtMs);
        const { response } = await dialog.showMessageBox({
          message: grants.length ? '选择要管理的浏览器授权' : '尚未配对任何浏览器',
          detail: '撤销后不会删除资料，也不会重新启用旧扩展库。需要继续独立使用时，请先从扩展回迁。',
          buttons: [
            '取消',
            ...grants.map(
              g =>
                g.profileLabel +
                ' · @' +
                g.displayHandle +
                ' · ' +
                g.partitionId.slice(-8) +
                (g.recallManagementGranted ? '（含那年今日管理）' : ''),
            ),
          ],
          cancelId: 0,
          defaultId: 0,
        });
        const grant = grants[response - 1];
        if (!grant) return;

        const eligibleSubScope = canHaveRecallSubScope(grant);
        if (grant.recallManagementGranted && typeof core.revokeRecallManagement === 'function') {
          const action = await dialog.showMessageBox({
            message: `管理 ${grant.profileLabel}（@${grant.displayHandle}）的授权`,
            detail: '可仅撤回「那年今日」回顾管理子范围（保留读取与其他已有权限），或彻底撤销该浏览器配对。',
            buttons: ['取消', '仅撤回那年今日管理', '撤销全部授权'],
            cancelId: 0,
            defaultId: 0,
          });
          if (action.response === 1) {
            await core.revokeRecallManagement(grant.pairingId);
            onAuthorityMutated?.();
          } else if (action.response === 2) {
            await core.revokePairing(grant.pairingId);
            onAuthorityMutated?.();
          }
          return;
        }

        if (eligibleSubScope && typeof core.grantRecallManagement === 'function') {
          const action = await dialog.showMessageBox({
            message: `管理 ${grant.profileLabel}（@${grant.displayHandle}）的授权`,
            detail: '此配对具备基础读取与设置管理权限，当前尚未开启「那年今日」回顾管理子范围。',
            buttons: ['取消', '授予那年今日管理', '撤销授权'],
            cancelId: 0,
            defaultId: 0,
          });
          if (action.response === 1) {
            await core.grantRecallManagement(grant.pairingId, {
              expectedPartitionId: grant.partitionId,
              expectedSessionEpoch: grant.sessionEpoch,
              expectedAuthRev: grant.authRev,
            });
            onAuthorityMutated?.();
          } else if (action.response === 2) {
            await core.revokePairing(grant.pairingId);
            onAuthorityMutated?.();
          }
          return;
        }

        const fallbackDetail = eligibleSubScope
          ? undefined
          : '该配对缺少基础「检索分区资料」或「管理设置」权限，无法单独补授「那年今日」回顾管理子范围。';
        const confirmRevoke = await dialog.showMessageBox({
          message: '撤销 ' + grant.profileLabel + ' 的授权？',
          ...(fallbackDetail ? { detail: fallbackDetail } : {}),
          buttons: ['取消', '撤销授权'],
          cancelId: 0,
          defaultId: 0,
        });
        if (confirmRevoke.response === 1) {
          await core.revokePairing(grant.pairingId);
          onAuthorityMutated?.();
        }
      },
    },
  ];
}
