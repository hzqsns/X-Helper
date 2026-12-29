import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { isSafeHttpsUrl } from '@xh/domain';

export interface HardenedWebPreferences {
  preload: string;
  contextIsolation: true;
  sandbox: true;
  nodeIntegration: false;
  webSecurity: true;
  spellcheck: false;
  navigateOnDragDrop: false;
}

export function createHardenedWebPreferences(preloadPath: string): HardenedWebPreferences {
  return {
    preload: preloadPath,
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    webSecurity: true,
    spellcheck: false,
    navigateOnDragDrop: false,
  };
}

export function validateExternalHttpsUrl(rawUrl: string): { ok: true; url: string } | { ok: false; code: 'UNSAFE_PROTOCOL'; error: string } {
  if (typeof rawUrl !== 'string' || rawUrl.length > 2048 || !isSafeHttpsUrl(rawUrl)) {
    return {
      ok: false,
      code: 'UNSAFE_PROTOCOL',
      error: '已拦截非 HTTPS 外部链接，禁止执行 file: / javascript: 等危险协议',
    };
  }
  return { ok: true, url: rawUrl };
}

export function isTrustedLocalSenderFrame(
  senderFrameUrl: string | undefined,
  expectedLocalHtmlPath: string,
): boolean {
  if (!senderFrameUrl) return false;
  try {
    const parsed = new URL(senderFrameUrl);
    if (parsed.protocol !== 'file:') return false;
    const actualFile = resolve(fileURLToPath(parsed));
    const expectedFile = resolve(expectedLocalHtmlPath);
    return actualFile === expectedFile;
  } catch {
    return false;
  }
}

export interface NavigationGuardTarget {
  on(event: 'will-navigate', listener: (ev: { preventDefault: () => void }, url: string) => void): unknown;
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): void;
}

export function attachNavigationGuards(contents: NavigationGuardTarget, allowedLocalHtmlPath: string) {
  contents.on('will-navigate', (event, targetUrl) => {
    if (!isTrustedLocalSenderFrame(targetUrl, allowedLocalHtmlPath)) {
      event.preventDefault();
    }
  });
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
}
