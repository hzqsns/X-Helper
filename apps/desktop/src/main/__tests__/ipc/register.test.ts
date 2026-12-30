import { it, expect, vi } from 'vitest';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

it('authorizes the actual WebContents and main frame regardless of the claimed URL role', async () => {
  const handle = vi.fn();
  vi.doMock('electron', () => ({ ipcMain: { handle } }));
  try {
    const { createRegistrar } = await import('@desktop/ipc/register');
    const html = resolve('apps/desktop/dist/index.html');
    const frame = { url: pathToFileURL(html).href + '?window=workbench' };
    const reference = { id: 1, mainFrame: frame };
    const workbench = { id: 2, mainFrame: frame };
    const register = createRegistrar(html, () => ({
      reference: { isDestroyed: () => false, webContents: reference },
      workbench: { isDestroyed: () => false, webContents: workbench }, palette: null,
    }));
    const listener = vi.fn();
    register('xh:setTheme', listener);
    const invoke = handle.mock.calls[0]![1];
    expect(() => invoke({ sender: reference, senderFrame: frame }, 'dark')).toThrow('FORBIDDEN_IPC_SENDER');
    expect(() => invoke({ sender: { ...workbench }, senderFrame: frame }, 'dark')).toThrow('FORBIDDEN_IPC_SENDER');
    expect(() => invoke({ sender: workbench, senderFrame: { ...frame } }, 'dark')).toThrow('FORBIDDEN_IPC_SENDER');
    const event = { sender: workbench, senderFrame: frame };
    expect(() => invoke(event, 'invalid')).toThrow('INVALID_ARGUMENT');
    expect(() => invoke(event, 'dark', 1)).toThrow('INVALID_ARGUMENT');
    invoke(event, 'light');
    expect(listener).toHaveBeenCalledExactlyOnceWith(event, 'light');
  } finally { vi.doUnmock('electron'); }
});
