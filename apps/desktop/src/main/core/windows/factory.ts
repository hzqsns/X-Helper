import { BrowserWindow, app, screen, session } from 'electron';
import { attachNavigationGuards, createHardenedWebPreferences } from '../security/index';
import { createWindowCoordinator } from './coordinator';


export function createDesktopWindows(options: {
  preloadPath: string;
  localHtmlPath: string;
  isMac: boolean;
  disableBlurDismiss: boolean;
  nowMs: () => number;
  customIdleEvictMs: number;
  initialDiagnosticsEnabled: boolean;
  quitting: () => boolean;
  theme: () => string;
  onChange: () => void;
  onWorkbenchFocus?: () => void;
}) {
  const { preloadPath, localHtmlPath, isMac, disableBlurDismiss, nowMs, customIdleEvictMs, initialDiagnosticsEnabled } = options;
  const EPHEMERAL_REFERENCE_PARTITION = 'xh-ephemeral-reference';
  const EPHEMERAL_PALETTE_PARTITION = 'xh-ephemeral-palette';
  let paletteWindow: BrowserWindow | null = null;
  let paletteInstanceSeq = 0;
  let currentPaletteInstanceId = 0;
  let paletteBootstrapFetched = false;
  let earlyKeystrokeBuffer = '';

  let referenceWindow: BrowserWindow | null = null;
  let workbenchWindow: BrowserWindow | null = null;
  function configureFloatingPanel(win: BrowserWindow, level: 'pop-up-menu' | 'floating') {
    win.setAlwaysOnTop(true, level);
    if (isMac) {
      win.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
    }
  }

  function clearEphemeralReferenceSession() {
    try {
      const refSession = session.fromPartition(EPHEMERAL_REFERENCE_PARTITION);
      void refSession.clearStorageData();
      void refSession.clearCache();
    } catch {
      /* App may not be ready or already shutting down */
    }
  }

  function createPaletteBrowserWindow(): { win: BrowserWindow; instanceId: number } {
    const cursorPoint = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursorPoint);
    const width = 660;
    const height = 470;
    const x = Math.round(display.workArea.x + (display.workArea.width - width) / 2);
    const y = Math.round(display.workArea.y + Math.min(130, display.workArea.height * 0.16));

    paletteInstanceSeq += 1;
    const instanceId = paletteInstanceSeq;
    currentPaletteInstanceId = instanceId;
    paletteBootstrapFetched = false;
    earlyKeystrokeBuffer = '';

    const win = new BrowserWindow({
      x,
      y,
      width,
      height,
      show: false,
      frame: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      type: isMac ? 'panel' : undefined,
      backgroundColor: options.theme() === 'dark' ? '#222327' : '#fdfdfe',
      webPreferences: {
        ...createHardenedWebPreferences(preloadPath),
        additionalArguments: ['--xh-role=palette'],
        partition: EPHEMERAL_PALETTE_PARTITION,
      },
    });
    attachNavigationGuards(win.webContents, localHtmlPath);
    configureFloatingPanel(win, 'pop-up-menu');

    // Buffer printable keystrokes typed after summon while rebuilt window HTML/React is still mounting
    win.webContents.on('before-input-event', (_event, input) => {
      if (paletteBootstrapFetched || currentPaletteInstanceId !== instanceId) return;
      if (input.type !== 'keyDown' || input.meta || input.control || input.alt) return;
      if (input.key === 'Backspace') {
        earlyKeystrokeBuffer = earlyKeystrokeBuffer.slice(0, -1);
      } else if (input.key.length === 1 && earlyKeystrokeBuffer.length < 256) {
        earlyKeystrokeBuffer += input.key;
      }
    });

    win.on('blur', () => {
      if (!disableBlurDismiss && paletteWindow === win) {
        coordinator.handlePaletteWindowBlur();
      }
    });
    win.on('closed', () => {
      if (paletteWindow === win) {
        paletteWindow = null;
      }
    });
    void win.loadFile(localHtmlPath, {
      query: { window: 'palette', instanceId: String(instanceId) },
    });
    return { win, instanceId };
  }

  function createReferenceBrowserWindow(): BrowserWindow {
    const display = screen.getPrimaryDisplay();
    const width = 360;
    const height = 320;
    const x = Math.round(display.workArea.x + display.workArea.width - width - 24);
    const y = Math.round(display.workArea.y + 32);

    const win = new BrowserWindow({
      x,
      y,
      width,
      height,
      show: false,
      frame: false,
      // Non-focusable floating panel: pointer clicks (copy code, compact, close ×) and -webkit-app-region: drag
      // work immediately while NEVER stealing keyWindow from external editor or catching key focus on Palette hide!
      focusable: false,
      resizable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      type: isMac ? 'panel' : undefined,
      backgroundColor: options.theme() === 'dark' ? '#222327' : '#fdfdfe',
      webPreferences: {
        ...createHardenedWebPreferences(preloadPath),
        additionalArguments: ['--xh-role=reference'],
        partition: EPHEMERAL_REFERENCE_PARTITION,
      },
    });
    attachNavigationGuards(win.webContents, localHtmlPath);
    configureFloatingPanel(win, 'floating');

    win.on('focus', () => {
      if (!options.quitting()) {
        options.onWorkbenchFocus?.();
      }
    });
    win.on('close', event => {
      if (!options.quitting()) {
        event.preventDefault();
        coordinator.closeReferenceCard();
      }
    });
    win.on('closed', () => {
      if (referenceWindow === win) {
        referenceWindow = null;
      }
    });
    void win.loadFile(localHtmlPath, { query: { window: 'reference' } });
    return win;
  }

  function createWorkbenchBrowserWindow(): BrowserWindow {
    const win = new BrowserWindow({
      width: 1020,
      height: 680,
      minWidth: 780,
      minHeight: 520,
      show: false,
      title: 'X-Helper · 桌面工作台',
      backgroundColor: options.theme() === 'dark' ? '#222327' : '#fdfdfe',
      webPreferences: { ...createHardenedWebPreferences(preloadPath), additionalArguments: ['--xh-role=workbench'] },
    });
    attachNavigationGuards(win.webContents, localHtmlPath);

    win.on('focus', () => {
      if (!options.quitting()) {
        options.onWorkbenchFocus?.();
      }
    });
    win.on('close', event => {
      if (!options.quitting()) {
        event.preventDefault();
        coordinator.closeWorkbenchAndFreeRenderer();
      }
    });
    win.on('closed', () => {
      if (workbenchWindow === win) {
        workbenchWindow = null;
      }
    });
    void win.loadFile(localHtmlPath, { query: { window: 'workbench' } });
    return win;
  }

  const coordinator = createWindowCoordinator({
    nowMs,
    isMac,
    initialDiagnosticsEnabled,
    idleDestroyDelayMs: customIdleEvictMs,
    ensurePaletteWindow: () => {
      if (!paletteWindow || paletteWindow.isDestroyed()) {
        const created = createPaletteBrowserWindow();
        paletteWindow = created.win;
        return created;
      }
      const cursorPoint = screen.getCursorScreenPoint();
      const display = screen.getDisplayNearestPoint(cursorPoint);
      const size = paletteWindow.getSize();
      const width = size[0] ?? 660;
      const x = Math.round(display.workArea.x + (display.workArea.width - width) / 2);
      const y = Math.round(display.workArea.y + Math.min(130, display.workArea.height * 0.16));
      paletteWindow.setPosition(x, y);
      return { win: paletteWindow, instanceId: currentPaletteInstanceId };
    },
    getPaletteWindow: () =>
      paletteWindow && !paletteWindow.isDestroyed()
        ? { win: paletteWindow, instanceId: currentPaletteInstanceId }
        : null,
    ensureReferenceWindow: () => {
      if (!referenceWindow || referenceWindow.isDestroyed()) {
        referenceWindow = createReferenceBrowserWindow();
      }
      return referenceWindow;
    },
    getReferenceWindow: () => referenceWindow,
    clearEphemeralReferenceSession,
    ensureWorkbenchWindow: () => {
      if (!workbenchWindow || workbenchWindow.isDestroyed()) {
        workbenchWindow = createWorkbenchBrowserWindow();
      }
      return workbenchWindow;
    },
    getWorkbenchWindow: () => workbenchWindow,
    hideAppForExternalFocus: () => {
      if (isMac) app.hide();
    },
    onBroadcastState: () => {
      options.onChange();
    },
  });


  return {
    coordinator,
    get paletteWindow() { return paletteWindow; },
    get referenceWindow() { return referenceWindow; },
    get workbenchWindow() { return workbenchWindow; },
    get currentPaletteInstanceId() { return currentPaletteInstanceId; },
    takeInput() {
      paletteBootstrapFetched = true;
      const value = earlyKeystrokeBuffer;
      earlyKeystrokeBuffer = '';
      return value;
    },
    prewarm() { paletteWindow = createPaletteBrowserWindow().win; },
  };
}
