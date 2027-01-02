import { defineContentScript } from 'wxt/utils/define-content-script';
import { startHome } from '../renderer/content/feed/home';
import { startPassiveTimeline } from '../renderer/content/passive/collector';

export default defineContentScript({
  matches: ['https://x.com/*'],
  runAt: 'document_idle',
  main(ctx) {
    const stopHome = startHome();
    // Starts the permission watcher only. Article collection requires a live grant.
    let stopPassive: (() => void) | undefined;
    try {
      stopPassive = startPassiveTimeline();
    } catch {
      stopPassive = undefined;
    }
    ctx.onInvalidated(() => {
      try {
        stopPassive?.();
      } finally {
        stopHome();
      }
    });
  },
});
