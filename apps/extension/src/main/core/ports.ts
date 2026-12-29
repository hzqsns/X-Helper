import type { ExtensionIdbProvider } from './storage/repositories';
import type { createSharedCoreRpcClient } from './native-messaging/core-rpc-client';

export type SharedCoreRpcClient = ReturnType<typeof createSharedCoreRpcClient>;

export interface ExtensionStorageRouterOptions {
  extIdb: ExtensionIdbProvider;
  sharedRpc: SharedCoreRpcClient;
  cache?: DownloadCache;
}

export interface DownloadCache {
  load(id: string, index: number): Promise<{ bytes: Uint8Array<ArrayBuffer>; digest: string } | undefined>;
  save(id: string, index: number, bytes: Uint8Array<ArrayBuffer>, digest: string): Promise<void>;
  clear(id: string): Promise<void>;
}

