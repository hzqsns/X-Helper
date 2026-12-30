import type { NativeMessagingPortLike } from './core-rpc-client';

export function connectNative(): NativeMessagingPortLike {
  const port = chrome.runtime.connectNative('org.xhelper.bridge');
  return {
    postMessage: value => port.postMessage(value),
    disconnect: () => port.disconnect(),
    onMessage: receive => port.onMessage.addListener(receive),
    onDisconnect: stop => port.onDisconnect.addListener(() => { stop(chrome.runtime.lastError?.message); }),
  };
}
