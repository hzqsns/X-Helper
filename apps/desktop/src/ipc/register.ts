import { ipcMain } from 'electron';
import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from 'electron';
import { isTrustedLocalSenderFrame } from '../main/core/security';
import { isAllowed, type Role } from './roles';
import { validArgument } from './handlers/validate';
import type { XHelperDesktopBridge } from './registry';

type WindowIdentity = Pick<BrowserWindow, 'isDestroyed'> & { readonly webContents: Pick<WebContents, 'id'> };

export function createRegistrar(html: string, windows: () => Record<Role, WindowIdentity | null>) {
  return (channel: `xh:${keyof XHelperDesktopBridge}`, listener: (event: IpcMainInvokeEvent, value: unknown) => unknown) => {
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      const name = channel.slice(3);
      const role = (['palette', 'workbench', 'reference'] as const).find(key => {
        const win = windows()[key];
        return win && !win.isDestroyed() && win.webContents === event.sender;
      });
      if (!role || !isAllowed(role, name) || event.senderFrame !== event.sender.mainFrame ||
          !isTrustedLocalSenderFrame(event.senderFrame?.url, html)) throw new Error('FORBIDDEN_IPC_SENDER');
      if (args.length > 1 || !validArgument(name, args[0])) throw new Error('INVALID_ARGUMENT');
      return listener(event, args[0]);
    });
  };
}
