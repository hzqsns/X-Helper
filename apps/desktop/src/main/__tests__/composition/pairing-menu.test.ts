import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { KeyboardEvent, MenuItem } from 'electron';

interface DialogCallOptions {
  buttons?: string[];
  detail?: string;
}

const { showMessageBox } = vi.hoisted(() => ({
  showMessageBox: vi.fn<(opts: DialogCallOptions) => Promise<{ response: number }>>(),
}));
vi.mock('electron', () => ({
  dialog: { showMessageBox },
}));

import { pairingMenu, type PairingMenuCorePort } from '../../composition/pairing-menu';
import type { PairingGrant } from '@xh/contracts';

function makeGrant(overrides: Partial<PairingGrant> = {}): PairingGrant {
  return {
    pairingId: 'pair_mori_01',
    profileLabel: 'Work Profile',
    partitionId: 'part_01mori8899',
    stableAccountId: 'acct_mori',
    displayHandle: 'mori',
    sessionEpoch: 1,
    authRev: 2,
    capabilities: ['read_search', 'manage_settings', 'import_delete'],
    recallManagementGranted: false,
    createdAtMs: 1_798_700_000_000,
    revokedAtMs: null,
    ...overrides,
  };
}

const dummyMenuItem = {} satisfies Partial<MenuItem>;
const dummyEvent: KeyboardEvent = {};

describe('pairingMenu recall sub-scope management', () => {
  beforeEach(() => {
    showMessageBox.mockReset();
  });

  it('allows granting and selectively revoking recall management sub-scope when base capabilities exist', async () => {
    let grant = makeGrant({ recallManagementGranted: false });
    const grantRecallManagement = vi.fn(async () => {
      grant = { ...grant, recallManagementGranted: true, authRev: grant.authRev + 1 };
      return { ok: true };
    });
    const revokeRecallManagement = vi.fn(async () => {
      grant = { ...grant, recallManagementGranted: false, authRev: grant.authRev + 1 };
      return { ok: true };
    });
    const revokePairing = vi.fn(async () => ({ ok: true }));
    let mutatedCount = 0;

    const core: PairingMenuCorePort = {
      isReady: () => true,
      listPartitions: async () => [],
      cancelUncommitted: async () => true,
      listPairings: async () => [grant],
      revokePairing,
      grantRecallManagement,
      revokeRecallManagement,
    };

    const items = pairingMenu(() => core, () => {
      mutatedCount += 1;
    });
    const manageClick = items[1]!.click!;
    const invokeMenu = () => Reflect.apply(manageClick, undefined, [dummyMenuItem, undefined, dummyEvent]);

    // 1. Select pairing 1 -> choose '授予那年今日管理' (button index 1)
    showMessageBox.mockResolvedValueOnce({ response: 1 }).mockResolvedValueOnce({ response: 1 });
    await invokeMenu();
    expect(grantRecallManagement).toHaveBeenCalledWith('pair_mori_01', {
      expectedPartitionId: 'part_01mori8899',
      expectedSessionEpoch: 1,
      expectedAuthRev: 2,
    });
    expect(revokePairing).not.toHaveBeenCalled();
    expect(mutatedCount).toBe(1);

    // 2. Now recallManagementGranted is true -> choose '仅撤回那年今日管理' (button index 1)
    showMessageBox.mockResolvedValueOnce({ response: 1 }).mockResolvedValueOnce({ response: 1 });
    await invokeMenu();
    expect(revokeRecallManagement).toHaveBeenCalledWith('pair_mori_01');
    expect(revokePairing).not.toHaveBeenCalled();
    expect(mutatedCount).toBe(2);
  });

  it('does not offer recall sub-scope grant when pairing lacks manage_settings base capability', async () => {
    const readOnlyGrant = makeGrant({
      capabilities: ['read_search'],
      recallManagementGranted: false,
    });
    const grantRecallManagement = vi.fn(async () => ({ ok: true }));
    const revokePairing = vi.fn(async () => ({ ok: true }));

    const core: PairingMenuCorePort = {
      isReady: () => true,
      listPartitions: async () => [],
      cancelUncommitted: async () => true,
      listPairings: async () => [readOnlyGrant],
      revokePairing,
      grantRecallManagement,
    };

    const items = pairingMenu(() => core);
    const manageClick = items[1]!.click!;
    showMessageBox.mockResolvedValueOnce({ response: 1 }).mockResolvedValueOnce({ response: 0 });
    await Reflect.apply(manageClick, undefined, [dummyMenuItem, undefined, dummyEvent]);

    expect(grantRecallManagement).not.toHaveBeenCalled();
    const secondDialogCall = showMessageBox.mock.calls[1]![0];
    expect(secondDialogCall.buttons).toEqual(['取消', '撤销授权']);
    expect(secondDialogCall.detail).toContain('缺少基础');
  });
});
