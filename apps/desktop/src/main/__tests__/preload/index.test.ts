import { expect, it, vi } from 'vitest';

it('registers named IPC operations and removes the same state listener', async () => {
  const invoke = vi.fn().mockResolvedValue({ ok: true });
  const on = vi.fn(), removeListener = vi.fn(), exposeInMainWorld = vi.fn();
  vi.doMock('electron', () => ({ ipcRenderer: { invoke, on, removeListener }, contextBridge: { exposeInMainWorld } }));
  process.argv.push('--xh-role=palette');
  try { await import('@desktop/preload/index'); } finally { process.argv.pop(); }
  const bridge = exposeInMainWorld.mock.calls[0]![1];
  await expect(bridge.getBootstrapState()).resolves.toEqual({ ok: true });
  expect(invoke).toHaveBeenCalledWith('xh:getBootstrapState');
  bridge.onStateUpdate(vi.fn())();
  expect(removeListener).toHaveBeenCalledWith('xh:state', on.mock.calls[0]![1]);
  vi.doUnmock('electron');
});

