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

    // Least-privilege check: only workbench role may invoke xh:getBookmarkLiveInsights
    const insightsListener = vi.fn();
    const palette = { id: 3, mainFrame: { url: pathToFileURL(html).href + '?window=palette' } };
    const registerWithPalette = createRegistrar(html, () => ({
      reference: { isDestroyed: () => false, webContents: reference },
      workbench: { isDestroyed: () => false, webContents: workbench },
      palette: { isDestroyed: () => false, webContents: palette },
    }));
    registerWithPalette('xh:getBookmarkLiveInsights', insightsListener);
    const invokeInsights = handle.mock.calls[1]![1];
    const validInput = { partitionId: 'part_01mori', querySeq: 1 };

    expect(() =>
      invokeInsights({ sender: palette, senderFrame: palette.mainFrame }, validInput),
    ).toThrow('FORBIDDEN_IPC_SENDER');
    expect(() =>
      invokeInsights({ sender: reference, senderFrame: frame }, validInput),
    ).toThrow('FORBIDDEN_IPC_SENDER');
    expect(() =>
      invokeInsights(event, { ...validInput, timeZone: 'UTC' }),
    ).toThrow('INVALID_ARGUMENT');

    invokeInsights(event, validInput);
    expect(insightsListener).toHaveBeenCalledExactlyOnceWith(event, validInput);
  } finally { vi.doUnmock('electron'); }
});
