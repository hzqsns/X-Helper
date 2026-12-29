import type { XHelperDesktopBridge } from '../../ipc/registry';

declare global {
  interface Window {
    xhelperDesktop: XHelperDesktopBridge;
  }
}

export const bridge = window.xhelperDesktop;
