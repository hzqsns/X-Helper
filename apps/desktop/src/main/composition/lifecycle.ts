import { app } from 'electron';

export function registerLifecycle(ready: () => Promise<void>, shutdown: () => Promise<void>) {
  app.on('window-all-closed', () => { /* Remain available from the tray. */ });
  let closing: Promise<void> | undefined;
  let stopped = false;
  app.on('before-quit', event => {
    if (stopped) return;
    event.preventDefault();
    closing ??= shutdown().finally(() => {
      stopped = true;
      app.quit();
    });
  });
  void app.whenReady().then(ready);
}
