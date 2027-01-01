import { expect, it, vi } from 'vitest';

it('registers named IPC operations by role and removes the same state listener', async () => {
  const invoke = vi.fn().mockResolvedValue({ ok: true });
  const on = vi.fn();
  const removeListener = vi.fn();
  const exposeInMainWorld = vi.fn();
  vi.doMock('electron', () => ({
    ipcRenderer: { invoke, on, removeListener },
    contextBridge: { exposeInMainWorld },
  }));

  process.argv.push('--xh-role=palette');
  try {
    await import('../../../preload/index');
  } finally {
    process.argv.pop();
  }
  const paletteBridge = exposeInMainWorld.mock.calls[0]![1];
  expect(paletteBridge.getBookmarkLiveInsights).toBeUndefined();
  expect(paletteBridge.listRecallPartitions).toBeUndefined();
  expect(paletteBridge.runRecall).toBeUndefined();
  expect(paletteBridge.requestRecallNotificationPermission).toBeUndefined();
  await paletteBridge.openWorkbenchSection('recall');
  expect(invoke).toHaveBeenCalledWith('xh:openWorkbenchSection', 'recall');
  await expect(paletteBridge.getBootstrapState()).resolves.toEqual({ ok: true });
  expect(invoke).toHaveBeenCalledWith('xh:getBootstrapState');
  paletteBridge.onStateUpdate(vi.fn())();
  expect(removeListener).toHaveBeenCalledWith('xh:state', on.mock.calls[0]![1]);

  vi.resetModules();
  exposeInMainWorld.mockClear();
  process.argv.push('--xh-role=reference');
  try {
    await import('../../../preload/index');
  } finally {
    process.argv.pop();
  }
  const refBridge = exposeInMainWorld.mock.calls[0]![1];
  expect(refBridge.runRecall).toBeUndefined();
  expect(refBridge.listRecallPartitions).toBeUndefined();
  expect(refBridge.openWorkbenchSection).toBeUndefined();

  vi.resetModules();
  exposeInMainWorld.mockClear();
  process.argv.push('--xh-role=workbench');
  try {
    await import('../../../preload/index');
  } finally {
    process.argv.pop();
  }
  const wbBridge = exposeInMainWorld.mock.calls[0]![1];
  await wbBridge.getBookmarkLiveInsights({ partitionId: 'part_01mori', querySeq: 3 });
  expect(invoke).toHaveBeenCalledWith('xh:getBookmarkLiveInsights', {
    partitionId: 'part_01mori',
    querySeq: 3,
  });
  await wbBridge.listRecallPartitions();
  expect(invoke).toHaveBeenCalledWith('xh:listRecallPartitions');
  await wbBridge.runRecall({
    partitionId: 'part_01mori',
    authorityEpoch: 2,
    querySeq: 1,
    op: 'summary',
  });
  expect(invoke).toHaveBeenCalledWith('xh:runRecall', {
    partitionId: 'part_01mori',
    authorityEpoch: 2,
    querySeq: 1,
    op: 'summary',
  });
  await wbBridge.grantRecallManagement('part_01mori');
  expect(invoke).toHaveBeenCalledWith('xh:grantRecallManagement', 'part_01mori');
  await wbBridge.requestRecallNotificationPermission();
  expect(invoke).toHaveBeenCalledWith('xh:requestRecallNotificationPermission');
  await wbBridge.clearRecallNotice();
  expect(invoke).toHaveBeenCalledWith('xh:clearRecallNotice');
  vi.doUnmock('electron');
});
