import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import {
  attachNavigationGuards,
  createHardenedWebPreferences,
  isTrustedLocalSenderFrame,
  validateExternalHttpsUrl,
} from '../../../core/security/index';

  it('enforces sandboxed webPreferences, strict HTTPS external links, and local sender frame validation', () => {
    const prefs = createHardenedWebPreferences('/app/desktop/dist/preload.cjs');
    expect(prefs).toMatchObject({
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
    });

    expect(validateExternalHttpsUrl('https://github.com/electron/fuses').ok).toBe(true);
    expect(validateExternalHttpsUrl('file:///etc/passwd').ok).toBe(false);
    expect(validateExternalHttpsUrl('javascript:alert(1)').ok).toBe(false);
    expect(validateExternalHttpsUrl('http://insecure.example.com').ok).toBe(false);

    const htmlPath = '/tmp/xhelper/desktop/dist/index.html';
    const validFrameUrl = pathToFileURL(htmlPath).toString() + '?window=palette&instanceId=1';
    expect(isTrustedLocalSenderFrame(validFrameUrl, htmlPath)).toBe(true);
    expect(isTrustedLocalSenderFrame('https://evil.example.com/index.html', htmlPath)).toBe(false);
    expect(isTrustedLocalSenderFrame('file:///etc/passwd', htmlPath)).toBe(false);

    let navListener: ((ev: { preventDefault: () => void }, url: string) => void) | undefined;
    let windowOpenResult: { action: string } | undefined;
    attachNavigationGuards(
      {
        on: (_ev, fn) => {
          navListener = fn;
        },
        setWindowOpenHandler: fn => {
          windowOpenResult = fn({ url: 'https://x.com' });
        },
      },
      htmlPath,
    );
    const preventDefault = vi.fn();
    navListener?.({ preventDefault }, 'https://x.com/home');
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(windowOpenResult).toEqual({ action: 'deny' });
  });

