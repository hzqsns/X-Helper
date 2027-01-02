import type { AuthRequestToken } from '@xh/contracts';
import type { ExtensionIdbProvider } from './storage/repositories';
import type { createSharedCoreRpcClient } from './native-messaging/core-rpc-client';

export type SharedCoreRpcClient = ReturnType<typeof createSharedCoreRpcClient>;

export type MigrationSettlementOutcome =
  | 'committed_shared'
  | 'committed_ext'
  | 'aborted_ext'
  | 'frozen_unknown';

export interface ExtensionStorageRouterOptions {
  extIdb: ExtensionIdbProvider;
  sharedRpc: SharedCoreRpcClient;
  cache?: DownloadCache;
  loadPairingAuth?: (partitionId: string) => Promise<AuthRequestToken | null>;
  savePairingAuth?: (partitionId: string, token: AuthRequestToken) => Promise<void>;
  beforeMigrationFreeze?: (partitionId: string) => Promise<void>;
  afterMigrationSettled?: (partitionId: string, outcome: MigrationSettlementOutcome) => Promise<void>;
}

export interface DownloadCache {
  load(id: string, index: number): Promise<{ bytes: Uint8Array<ArrayBuffer>; digest: string } | undefined>;
  save(id: string, index: number, bytes: Uint8Array<ArrayBuffer>, digest: string): Promise<void>;
  clear(id: string): Promise<void>;
}

