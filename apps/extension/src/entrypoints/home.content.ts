import { defineContentScript } from 'wxt/utils/define-content-script';
import { startHome } from '../renderer/content/feed/home';

export default defineContentScript({
  matches: ['https://x.com/*'],
  runAt: 'document_idle',
  main(ctx) {
    ctx.onInvalidated(startHome());
  },
});
