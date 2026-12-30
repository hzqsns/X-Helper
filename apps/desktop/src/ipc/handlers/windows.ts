import { clipboard, shell } from 'electron';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import type { createRegistrar } from '../register';
import type { DesktopBootstrapState, WakeupTriggerSource } from '../registry';
import type { createWindowCoordinator } from '../../main/core/windows/coordinator';
import { validateExternalHttpsUrl } from '../../main/core/security';

export function registerWindowHandlers(
  handle: ReturnType<typeof createRegistrar>,
  coordinator: ReturnType<typeof createWindowCoordinator>,
  isFromPalette: (event: IpcMainInvokeEvent) => boolean,
  buildScopedBootstrapState: (sender: WebContents) => DesktopBootstrapState,
  nowMs: () => number,
  isTestMode: boolean,
) {
  handle('xh:copyText', (event, text: unknown) => {
    const finishOp = isFromPalette(event) ? coordinator.beginPaletteOperation() : null;
    try {
      if (typeof text === 'string' && text.length <= 64_000) {
        clipboard.writeText(text);
      }
    } finally {
      finishOp?.();
    }
  });

  handle('xh:openExternalHttps', async (event, rawUrl: unknown) => {
    const finishOp = isFromPalette(event) ? coordinator.beginPaletteOperation() : null;
    try {
      const check = validateExternalHttpsUrl(typeof rawUrl === 'string' ? rawUrl : '');
      if (!check.ok) {
        return { ok: false, error: check.error };
      }
      if (!isTestMode) {
        await shell.openExternal(check.url);
      }
      return { ok: true };
    } finally {
      finishOp?.();
    }
  });

  handle('xh:summonPalette', (event, rawSource: unknown) => {
    const entryTs = nowMs();
    const source: WakeupTriggerSource =
      rawSource === 'ipc_test' ? 'ipc_test' : 'workbench_ui';
    coordinator.summonPalette(source, entryTs);
  });

  handle('xh:dismissPalette', (event, reason: unknown) => {
    coordinator.dismissPalette(reason === 'copy_complete' ? 'copy_complete' : 'escape_cancel');
  });

  handle('xh:reportPaletteInputFocused', (event, payload: unknown) => {
    if (!payload || typeof payload !== 'object') {
      return { accepted: false, reason: 'invalid_payload' };
    }
    const { wakeupNonce, paletteInstanceId } = payload as {
      wakeupNonce?: unknown;
      paletteInstanceId?: unknown;
    };
    if (typeof wakeupNonce !== 'number' || typeof paletteInstanceId !== 'number') {
      return { accepted: false, reason: 'invalid_payload' };
    }
    return coordinator.reportPaletteInputFocused({
      wakeupNonce,
      paletteInstanceId,
      senderMatchesPalette: isFromPalette(event),
    });
  });

  handle('xh:setDiagnosticsEnabled', (event, enabled: unknown) => {
    coordinator.setDiagnosticsEnabled(Boolean(enabled));
    return buildScopedBootstrapState(event.sender);
  });

  handle('xh:clearDiagnostics', event => {
    coordinator.clearDiagnostics();
    return buildScopedBootstrapState(event.sender);
  });

  handle('xh:getDiagnosticsMetrics', () => {
    return coordinator.getMetrics();
  });
}
