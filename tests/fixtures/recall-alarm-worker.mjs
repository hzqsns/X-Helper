// This entry is bundled only into a disposable extension, never into WXT output.
/* global NATIVE_PROBE */
import { registerMessages } from '../../apps/extension/src/messaging/register';
import { assembleExtensionRuntime } from '../../apps/extension/src/main/composition/library';
import { createIndexedDbExtensionBackend } from '../../apps/extension/src/main/core/storage/idb-backend';
import { getIdbRecallHost } from '../../apps/extension/src/main/core/storage/recall';
import {
  createChromeRecallHostPlatform, RECALL_ALARM_NAME, EXTENSION_RECALL_DELIVERY_RELEASE_ENABLED,
} from '../../apps/extension/src/main/core/recall-delivery';

if (EXTENSION_RECALL_DELIVERY_RELEASE_ENABLED) throw Error('Review the release gate before testing');
const platform = createChromeRecallHostPlatform();
const nativeShow = platform.notifications.show;
const store = chrome.storage.local;
if (!NATIVE_PROBE) {
  // This build cannot show a notification, even if the browser would allow it.
  platform.permissions.hasNotificationPermission = async () => !(await store.get('denied')).denied;
  platform.notifications.withdraw = async () => { await store.set({ withdrawn: true }); };
}
platform.notifications.show = async (token, payload) => {
  const { calls = 0 } = await store.get('calls');
  const redacted = /^rcn_[0-9a-f]{32}$/.test(token)
    && payload.title === '那年今日'
    && payload.message === '往年的今天，你留下过记录。点开看看吧。'
    && Object.keys(payload).length === 2;
  await store.set({ calls: calls + 1, redacted });
  if (!redacted || calls > 0) return { accepted: false };
  const result = NATIVE_PROBE ? await nativeShow(token, payload) : { accepted: true };
  await store.set({ accepted: result.accepted });
  return result;
};

const backend = createIndexedDbExtensionBackend();
const host = assembleExtensionRuntime({
  backend, timeZone: () => 'UTC', recallPlatform: platform, recallDeliveryReleaseEnabled: true,
});
registerMessages(() => host);
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === RECALL_ALARM_NAME) void store.set({ alarmFired: true });
});

if (NATIVE_PROBE) {
  let listening = false;
  function observeClick() {
    if (!listening && chrome.notifications?.onClicked) {
      listening = true;
      chrome.notifications.onClicked.addListener(() => { void store.set({ clicked: true }); });
    }
  }
  observeClick();
  chrome.permissions.onAdded.addListener(observeClick);
} else {
  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area !== 'local') return;
    if (changes.denied?.newValue) await host.delivery.checkDueAndSync('permission_revoked');
    if (changes.testClick?.newValue) {
      const state = await getIdbRecallHost(backend);
      if (state?.clickToken) {
        const outcome = await host.delivery.handleNotificationClick(state.clickToken.token);
        await store.set({ clicked: outcome.ok });
      }
    }
  });
}
