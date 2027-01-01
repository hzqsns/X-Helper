import { expect, it, vi } from 'vitest';

it('registers named IPC operations and removes the same state listener', async () => {
  const invoke = vi.fn().mockResolvedValue({ ok: true });
  const on = vi.fn(), removeListener = vi.fn(), exposeInMainWorld = vi.fn();
  vi.doMock('electron', () => ({ ipcRenderer: { invoke, on, removeListener }, contextBridge: { exposeInMainWorld } }));
  process.argv.push('--xh-role=palette');
  try { await import('@desktop/preload/index'); } finally { process.argv.pop(); }
  const bridge = exposeInMainWorld.mock.calls[0]![1];
  expect(bridge.getBookmarkLiveInsights).toBeUndefined();
  await expect(bridge.getBootstrapState()).resolves.toEqual({ ok: true });
  expect(invoke).toHaveBeenCalledWith('xh:getBootstrapState');
  bridge.onStateUpdate(vi.fn())();
  expect(removeListener).toHaveBeenCalledWith('xh:state', on.mock.calls[0]![1]);

  vi.resetModules();
  exposeInMainWorld.mockClear();
  process.argv.push('--xh-role=workbench');
  try { await import('@desktop/preload/index'); } finally { process.argv.pop(); }
  const wbBridge = exposeInMainWorld.mock.calls[0]![1];
  await wbBridge.getBookmarkLiveInsights({ partitionId: 'part_01mori', querySeq: 3 });
  expect(invoke).toHaveBeenCalledWith('xh:getBookmarkLiveInsights', {
    partitionId: 'part_01mori',
    querySeq: 3,
  });
  vi.doUnmock('electron');
});

