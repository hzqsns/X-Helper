// Local Core Service hosted inside Electron Main process (ADR-009):
// - Acquires exclusive `core.lock` + spawns dedicated `core-sqlite-worker.cjs` Worker thread
// - Listens on private `core.sock` (0600 permissions; auto-shortens path when userData > 90 bytes for macOS 104B sun_path limit)
// - Enforces `(pairingId, partitionId, sessionEpoch, authRev)` & 6-action capabilities on all Native Host socket frames

import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type {
  AuthRequestToken,
  AuthorityLedgerRecord,
  BookmarkDeleteInput,
  BookmarkUpdateStateInput,
  BookmarkUpsertInput,
  DisplayedRefCardPost,
  FootprintControlInput,
  FootprintRecordInput,
  OpenRefCardReceipt,
  PairingCapability,
  PairingGrant,
  PartitionInvalidationEvent,
  PartitionMigrationBundle,
  RecallContext,
  RecallHostState,
  RecallPartition,
  RecallReply,
  RecallRequest,
  RecallState,
  SearchPartitionInput,
  SearchPartitionResult,
  StorageResult,
  StoredBookmarkRecord,
  StoredReminderRecord,
  TimelineImportBatchInput,
} from '@xh/contracts';
import type {
  BookmarkLiveInsightsSnapshotResult,
  BookmarkLiveInsightsWorkerResult,
  MediaStoreInput,
  PartitionRecallPreflightSummary,
  ReconciledRecallMutation,
  WorkerResponseEnvelope,
} from '../engine/models';

import { writeNativeFrame } from '../protocol';
import { dispatchSocketRpc } from './dispatcher';
import { handlePeerConnection } from './socket-server';
import { ALL_PAIRING_CAPABILITIES, isValidPartitionId, isValidRecallState } from '@xh/contracts';
import { handleOf } from '@xh/domain';

export interface PairingProposal {
  confirmVerifiedRename?: boolean;
  incomingStableAccountId?: string | null;
  existing?: Pick<AuthorityLedgerRecord, 'displayHandle' | 'mode'>;
  profileLabel: string;
  incomingHandle: string;
  requestedPartitionId: string;
  capabilities: readonly PairingCapability[];
}

export interface RecallGrantProposal {
  pairingId: string;
  profileLabel: string;
  partitionId: string;
  displayHandle: string;
  stableAccountId: string | null;
  capabilities: readonly PairingCapability[];
  currentAuthRev: number;
  isReissue?: boolean;
}

export interface CoreEndpointManifest {
  socketPath: string;
  pid: number;
  startedAtMs: number;
}

export interface SocketRpcRequest {
  reqId: string;
  op: string;
  auth?: AuthRequestToken;
  payload?: unknown;
}

export interface SocketRpcResponse {
  reqId: string;
  ok: boolean;
  code?: string;
  error?: string;
  data?: unknown;
}

export interface VerifiedOpenRefCardContext {
  pairingId: string;
  partitionId: string;
  sourceDisplayHandle: string;
  reqId: string;
  grantCapabilities: readonly PairingCapability[];
  displayedPost: DisplayedRefCardPost;
}

export type OpenRefCardHostResult =
  | ({ ok: true } & OpenRefCardReceipt)
  | {
      ok: false;
      code: 'DESKTOP_GUI_OFFLINE' | 'SUPERSEDED' | 'INVALID_INPUT' | 'FORBIDDEN';
      error: string;
    };

export interface LocalCoreServiceOptions {
  userDataDir: string;
  workerScriptPath: string;
  approvePairing?: (proposal: PairingProposal) => Promise<boolean>;
  approveRecallGrant?: (proposal: RecallGrantProposal) => Promise<boolean>;
  workerCallTimeoutMs?: number;
  clock?: () => number;
  timeZone?: () => string;
  onUnavailable?: () => void;
  guiReady?: () => boolean;
  openRefCard?: (ctx: VerifiedOpenRefCardContext) => Promise<OpenRefCardHostResult> | OpenRefCardHostResult;
  customMediaDir?: string;
  onDataChanged?: () => void;
}

const REDACTED_CORRUPT_RECALL_SENTINEL: RecallState = Object.freeze({
  ownerAccountId: null,
  recallRev: -1,
  enabled: false,
  timelineEnabled: false,
  passiveEnabled: false,
  hiddenPostIds: [],
  mutedMonthDays: [],
  lastSeenDate: null,
  dismissal: null,
  occupiedDay: null,
  receipts: [],
});

export function redactLedgerRecall(
  ledger: AuthorityLedgerRecord | null | undefined,
  options?: { preserveCorruptSentinel?: boolean },
): AuthorityLedgerRecord | null {
  if (!ledger) return null;
  if (ledger.recall === undefined) return ledger;
  if (options?.preserveCorruptSentinel && !isValidRecallState(ledger.recall)) {
    return { ...ledger, recall: REDACTED_CORRUPT_RECALL_SENTINEL };
  }
  const copy: AuthorityLedgerRecord = { ...ledger };
  delete copy.recall;
  return copy;
}

function resolveSafeSocketPath(userDataDir: string): string {
  const candidate = join(userDataDir, 'core.sock');
  // macOS sockaddr_un.sun_path max length is 104 bytes (103 ASCII chars + NUL)
  if (Buffer.byteLength(candidate, 'utf8') <= 96) {
    return candidate;
  }
  const hash = createHash('sha256').update(userDataDir, 'utf8').digest('hex').slice(0, 14);
  return join(tmpdir(), `xh-core-${hash}`, 'core.sock');
}

function isSocketAlive(socketPath: string, timeoutMs = 250): Promise<boolean> {
  return new Promise(resolve => {
    const client = createConnection(socketPath);
    const timer = setTimeout(() => {
      client.destroy();
      resolve(false);
    }, timeoutMs);
    client.once('connect', () => {
      clearTimeout(timer);
      client.end();
      resolve(true);
    });
    client.once('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

async function ownerMayBeStarting(path: string) {
  if (Date.now() - (await stat(path)).mtimeMs >= 30_000) return false;
  const raw = await readFile(path, 'utf8');
  let pid: number | null = null;
  try { pid = JSON.parse(raw)?.pid; } catch { /* A writer may not have finished writing the PID yet. */ }
  if (pid && Number.isSafeInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0); // Existence probe, no signal is delivered.
      return true;
    } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
  }
  return Date.now() - (await stat(path)).mtimeMs < 30000;
}

export class LocalCoreService {
  readonly userDataDir: string;
  readonly dbPath: string;
  readonly mediaDir: string;
  readonly lockPath: string;
  readonly endpointManifestPath: string;
  readonly socketPath: string;

  private readonly workerScriptPath: string;
  private readonly onDataChanged?: () => void;
  private lockHandle: FileHandle | null = null;
  private worker: Worker | null = null;
  private server: Server | null = null;
  private readonly peers = new Set<Socket>();
  private readonly peerWatches = new Map<Socket, Map<string, string>>();
  private readonly partitionRevisions = new Map<string, number>();
  private reqSeq = 0;
  private readonly pendingWorkerCalls = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private started = false;
  private restartAttempts = 0;
  private restarting?: Promise<void>;

  private async recoverWorker() {
    while (this.started && !this.worker && this.restartAttempts < 2) {
      const delay = 100 * 2 ** this.restartAttempts++;
      await new Promise(resolve => setTimeout(resolve, delay));
      if (!this.started) return;
      try {
        await this.spawnSqliteWorker();
        if (this.started) this.notifyChange();
        return;
      } catch {
        // Retain socket and lock, refuse calls until ready.
      }
    }
  }

  private runtimeInfo: {
    nodeVersion: string;
    electronVersion: string | null;
    sqliteVersion: string;
  } | null = null;

  constructor(private readonly options: LocalCoreServiceOptions) {
    this.userDataDir = options.userDataDir;
    this.workerScriptPath = options.workerScriptPath;
    this.onDataChanged = options.onDataChanged;
    this.dbPath = join(options.userDataDir, 'core.sqlite');
    this.mediaDir = options.customMediaDir ?? join(options.userDataDir, 'media');
    this.lockPath = join(options.userDataDir, 'core.lock');
    this.endpointManifestPath = join(options.userDataDir, 'core-endpoint.json');
    this.socketPath = resolveSafeSocketPath(options.userDataDir);
  }

  isReady(): boolean {
    return this.started && this.worker !== null && this.server !== null;
  }

  getRuntimeInfo() {
    return this.runtimeInfo;
  }

  async start(): Promise<void> {
    if (this.stopping) await this.stopping;
    if (this.started) {
      if (this.worker || this.restarting) return;
      await this.stop();
    }
    this.restartAttempts = 0;
    await mkdir(this.userDataDir, { recursive: true, mode: 0o700 });
    await mkdir(join(this.socketPath, '..'), { recursive: true, mode: 0o700 });

    // 1. Acquire exclusive `core.lock` (detecting live contender vs stale crash file)
    try {
      this.lockHandle = await open(this.lockPath, 'wx', 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        const before = await stat(this.lockPath);
        if (await ownerMayBeStarting(this.lockPath) || await isSocketAlive(this.socketPath) ||
            (await stat(this.lockPath)).ino !== before.ino) {
          throw new Error(
            'CORE_LOCK_CONFLICT: Another active LocalCoreService already holds core.lock',
            { cause: err },
          );
        }
        // Stale crash lockfile whose socket is dead -> safe to reclaim; SQLite EXCLUSIVE lock provides 2nd kernel barrier!
        await rm(this.lockPath, { force: true });
        this.lockHandle = await open(this.lockPath, 'wx', 0o600);
      } else {
        throw err;
      }
    }
    try {
      await this.lockHandle.writeFile(
        JSON.stringify({ pid: process.pid, token: randomUUID(), startedAtMs: Date.now() }) + '\n',
        'utf8',
      );
      await this.spawnSqliteWorker();
      await this.startUnixSocketServer();
      const manifest: CoreEndpointManifest = {
        socketPath: this.socketPath,
        pid: process.pid,
        startedAtMs: Date.now(),
      };
      await writeFile(this.endpointManifestPath, JSON.stringify(manifest, null, 2) + '\n', {
        encoding: 'utf8',
        mode: 0o600,
      });
      this.started = true;
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  private spawnSqliteWorker(): Promise<void> {
    return new Promise((resolve, reject) => {
      const w = new Worker(this.workerScriptPath, {
        workerData: { dbPath: this.dbPath, mediaDir: this.mediaDir },
      });
      let settled = false;
      const deadline = setTimeout(() => {
        if (settled) return;
        settled = true;
        void w.terminate();
        reject(new Error('CORE_WORKER_INIT_TIMEOUT'));
      }, 15000);

      w.on('message', (msg: unknown) => {
        if (!msg || typeof msg !== 'object') return;
        const m = msg as { type?: string; runtime?: LocalCoreService['runtimeInfo']; error?: string } & Partial<WorkerResponseEnvelope>;
        if (m.type === 'ready') {
          if (settled) return;
          clearTimeout(deadline);
          this.runtimeInfo = m.runtime ?? null;
          this.worker = w;
          settled = true;
          resolve();
          return;
        }
        if (m.type === 'init_error') {
          if (settled) return;
          clearTimeout(deadline);
          settled = true;
          void w.terminate();
          reject(new Error(m.error ?? 'CORE_WORKER_INIT_FAILED'));
          return;
        }
        if (typeof m.id === 'number') {
          const pending = this.pendingWorkerCalls.get(m.id);
          if (!pending) return;
          this.pendingWorkerCalls.delete(m.id);
          if (m.ok) {
            pending.resolve(m.result);
          } else {
            pending.reject(new Error(m.error ?? 'WORKER_CALL_FAILED'));
          }
        }
      });

      w.once('error', err => {
        clearTimeout(deadline);
        if (!settled) {
          settled = true;
          reject(err);
        }
        if (this.worker !== w) return;
        for (const p of this.pendingWorkerCalls.values()) p.reject(new Error('TIMEOUT_UNCONFIRMED', { cause: err }));
        this.pendingWorkerCalls.clear();
      });

      w.once('exit', code => {
        clearTimeout(deadline);
        if (!settled) {
          settled = true;
          reject(new Error(`SQLite Worker exited during startup with code ${code}`));
        }
        if (this.worker !== w && this.started) return;
        for (const p of this.pendingWorkerCalls.values()) p.reject(new Error('TIMEOUT_UNCONFIRMED'));
        this.pendingWorkerCalls.clear();
        if (this.worker === w) {
          this.worker = null;
          if (this.started) {
            this.options.onUnavailable?.();
            this.restarting = this.recoverWorker().finally(() => { this.restarting = undefined; });
          }
        }
      });
    });
  }

  private async startUnixSocketServer(): Promise<void> {
    await rm(this.socketPath, { force: true });
    await new Promise<void>((resolve, reject) => {
      const srv = createServer(socket =>
        handlePeerConnection(
          socket,
          this.peers,
          (req, peer) => dispatchSocketRpc(this, req, peer),
          peer => this.unregisterPeerPartitionWatch(peer),
        ),
      );
      srv.once('error', reject);
      srv.listen(this.socketPath, async () => {
        srv.removeListener('error', reject);
        try {
          await chmod(this.socketPath, 0o600);
          this.server = srv;
          resolve();
        } catch (err) {
          srv.close();
          reject(err);
        }
      });
    });
  }

  private callWorker<T>(method: string, params: unknown[]): Promise<T> {
    if (!this.worker) {
      return Promise.reject(new Error('CORE_UNAVAILABLE'));
    }
    return this.callWorkerOn(this.worker, method, params) as Promise<T>;
  }


  async getAuthorityState(partitionId: string): Promise<AuthorityLedgerRecord | null> {
    const res = await this.callWorker<AuthorityLedgerRecord | null>('getAuthorityState', [partitionId]);
    return redactLedgerRecall(res, { preserveCorruptSentinel: true });
  }

  inspectPartitionRecallPreflight(partitionId: string): Promise<PartitionRecallPreflightSummary> {
    return this.callWorker<PartitionRecallPreflightSummary>('inspectPartitionRecallPreflight', [
      partitionId,
    ]);
  }

  async listPartitions(): Promise<AuthorityLedgerRecord[]> {
    const rows = await this.callWorker<AuthorityLedgerRecord[]>('listPartitions', []);
    return rows.map(row => redactLedgerRecall(row)!);
  }

  async ensurePartition(input: {
    partitionId: string;
    displayHandle: string;
    displayName?: string;
    stableAccountId?: string | null;
    mode?: 'EXT_IDB' | 'SHARED_SQLITE';
    authorityEpoch?: number;
    footprintState?: 'off' | 'active' | 'paused';
    dailyDigestEnabled?: boolean;
    nowMs?: number;
  }): Promise<AuthorityLedgerRecord> {
    const res = await this.callWorker<AuthorityLedgerRecord>('ensurePartition', [input]);
    return redactLedgerRecall(res)!;
  }

  async pairProfile(input: {
    pairingId?: string;
    profileLabel: string;
    incomingHandle: string;
    incomingStableAccountId?: string | null;
    explicitConfirmPartitionId?: string | null;
    requestedPartitionId?: string;
    confirmedMode?: AuthorityLedgerRecord['mode'] | null;
    confirmedPreviousHandle?: string;
    capabilities?: readonly PairingCapability[];
    recallManagementGranted?: boolean;
    nowMs?: number;
  }) {
    const res = await this.callWorker<
      | { ok: true; grant: PairingGrant; ledger: AuthorityLedgerRecord }
      | { ok: false; code: 'CONFIRMATION_REQUIRED' | 'INVALID_INPUT'; candidatePartitionId?: string; error: string }
    >('pairProfile', [input]);
    if (!res.ok) return res;
    return { ...res, ledger: redactLedgerRecall(res.ledger)! };
  }

  listPairings() {
    return this.callWorker<PairingGrant[]>('listPairings', []);
  }

  async grantRecallManagement(
    pairingId: string,
    options?: {
      expectedPartitionId?: string;
      expectedSessionEpoch?: number;
      expectedAuthRev?: number;
    },
  ) {
    const res = await this.callWorker<
      | { ok: true; grant: PairingGrant; token: AuthRequestToken }
      | { ok: false; code: 'UNPAIRED' | 'FORBIDDEN'; error: string }
    >('grantRecallManagement', [pairingId, options]);
    if (res.ok) {
      this.clearPairingWatches(pairingId);
      this.notifyChange();
    }
    return res;
  }

  async revokeRecallManagement(pairingId: string) {
    const res = await this.callWorker<
      | { ok: true; grant: PairingGrant }
      | { ok: false; code: 'UNPAIRED'; error: string }
    >('revokeRecallManagement', [pairingId]);
    if (res.ok) {
      this.clearPairingWatches(pairingId);
      this.notifyChange();
    }
    return res;
  }

  async cancelUncommitted(partitionId: string, migrationId: string) {
    const cancelled = await this.callWorker<boolean>('cancelUncommitted', [partitionId, migrationId]);
    if (cancelled) this.notifyChange();
    return cancelled;
  }

  revokePairing(pairingId: string, nowMs?: number) {
    return this.callWorker<{ ok: boolean }>('revokePairing', [pairingId, nowMs]).then(result => {
      if (result.ok) {
        this.clearPairingWatches(pairingId);
        this.notifyChange();
      }
      return result;
    });
  }

  getPartitionRevision(partitionId: string): number {
    return this.partitionRevisions.get(partitionId) ?? 0;
  }

  registerPeerPartitionWatch(
    socket: Socket | undefined,
    partitionId: string,
    pairingId: string,
  ): number {
    const rev = this.getPartitionRevision(partitionId);
    if (!socket || socket.destroyed) return rev;
    let bucket = this.peerWatches.get(socket);
    if (!bucket) {
      bucket = new Map<string, string>();
      this.peerWatches.set(socket, bucket);
    }
    bucket.set(partitionId, pairingId);
    return rev;
  }

  unregisterPeerPartitionWatch(socket: Socket | undefined, partitionId?: string): void {
    if (!socket) return;
    if (partitionId === undefined) {
      this.peerWatches.delete(socket);
      return;
    }
    const bucket = this.peerWatches.get(socket);
    if (!bucket) return;
    bucket.delete(partitionId);
    if (bucket.size === 0) {
      this.peerWatches.delete(socket);
    }
  }

  private clearPairingWatches(pairingId: string): void {
    for (const [sock, bucket] of this.peerWatches) {
      for (const [partId, watchedPairingId] of bucket) {
        if (watchedPairingId === pairingId) {
          bucket.delete(partId);
        }
      }
      if (bucket.size === 0) {
        this.peerWatches.delete(sock);
      }
    }
  }

  private clearPartitionWatches(partitionId: string): void {
    for (const [sock, bucket] of this.peerWatches) {
      bucket.delete(partitionId);
      if (bucket.size === 0) {
        this.peerWatches.delete(sock);
      }
    }
  }

  notifyPartitionInvalidated(partitionId: string): number {
    const nextRev = (this.partitionRevisions.get(partitionId) ?? 0) + 1;
    this.partitionRevisions.set(partitionId, nextRev);
    const frame: PartitionInvalidationEvent = {
      event: true,
      type: 'core.partitionInvalidated',
      partitionId,
      revision: nextRev,
    };
    for (const [sock, bucket] of this.peerWatches) {
      if (sock.destroyed) {
        this.peerWatches.delete(sock);
        continue;
      }
      if (!bucket.has(partitionId)) continue;
      try {
        writeNativeFrame(sock, frame);
      } catch {
        /* ignore closing peer socket */
      }
    }
    return nextRev;
  }

  verifyAuth(token: AuthRequestToken, capability: PairingCapability) {
    return this.callWorker<
      { ok: true; grant: PairingGrant } | { ok: false; code: 'UNPAIRED' | 'FORBIDDEN'; error: string }
    >('verifyAuth', [token, capability]);
  }

  async bookmarkUpsert(input: BookmarkUpsertInput) {
    const res = await this.callWorker<
      StorageResult<{ saveId: string; superseded?: boolean; postId: string; status: StoredBookmarkRecord['status']; updatedRev: number }>
    >('bookmarkUpsert', [input]);
    if (res.ok && !res.superseded) {
      this.notifyPartitionInvalidated(input.partitionId);
    }
    return res;
  }

  async bookmarkUpdateState(input: BookmarkUpdateStateInput) {
    const res = await this.callWorker<
      StorageResult<{ saveId: string; superseded?: boolean; postId: string; status: StoredBookmarkRecord['status']; updatedRev: number; cancelledReminders: number }>
    >('bookmarkUpdateState', [input]);
    if (res.ok && !res.superseded) {
      this.notifyPartitionInvalidated(input.partitionId);
    }
    return res;
  }

  async bookmarkDelete(input: BookmarkDeleteInput) {
    const res = await this.callWorker<
      StorageResult<{ deletedSaveId: string; superseded?: boolean; postId: string; deletedAtMs: number }>
    >('bookmarkDelete', [input]);
    if (res.ok && !res.superseded) {
      this.notifyPartitionInvalidated(input.partitionId);
    }
    return res;
  }

  getBookmark(partitionId: string, postId: string) {
    return this.callWorker<StoredBookmarkRecord | null>('getBookmark', [partitionId, postId]);
  }

  getAppliedMutation(partitionId: string, mutationId: string) {
    return this.callWorker<{
      partitionId: string;
      mutationId: string;
      postId: string;
      saveId: string;
      superseded: boolean;
      operation: 'delete' | 'state' | 'upsert';
      status?: StoredBookmarkRecord['status'];
      updatedRev?: number;
    } | null>('getAppliedMutation', [partitionId, mutationId]);
  }

  getAppliedRecallMutation(input: {
    partitionId: string;
    mutationId: string;
    actorId: string;
    canManage: boolean;
    canImport: boolean;
  }) {
    return this.callWorker<ReconciledRecallMutation | null>('getAppliedRecallMutation', [input]);
  }

  storeMediaAsset(input: MediaStoreInput) {
    return this.callWorker<
      StorageResult<{ sha256: string; refCount: number; filePath: string }>
    >('storeMediaAsset', [input]);
  }

  async footprintRecord(input: FootprintRecordInput) {
    const res = await this.callWorker<StorageResult<{ countAfterWrite: number }>>('footprintRecord', [input]);
    if (res.ok) {
      this.notifyPartitionInvalidated(input.partitionId);
    }
    return res;
  }

  async footprintControl(input: FootprintControlInput) {
    const res = await this.callWorker<
      StorageResult<{
        footprintState: AuthorityLedgerRecord['footprintState'];
        clearEpoch: number;
        footprintMutationRev: number;
      }>
    >('footprintControl', [input]);
    if (res.ok) {
      this.notifyPartitionInvalidated(input.partitionId);
    }
    return res;
  }

  async timelineImportBatch(input: TimelineImportBatchInput) {
    const res = await this.callWorker<StorageResult<{ added: number; updated: number; skipped: number }>>(
      'timelineImportBatch',
      [input],
    );
    if (res.ok && (res.added > 0 || res.updated > 0)) {
      this.notifyPartitionInvalidated(input.partitionId);
    }
    return res;
  }

  async recall(request: RecallRequest, context: RecallContext): Promise<RecallReply> {
    if (!this.isReady()) {
      return {
        ok: false,
        error: 'CORE_UNAVAILABLE',
        code: 'CORE_UNAVAILABLE',
      };
    }
    try {
      const res = await this.callWorker<RecallReply>('recall', [request, context]);
      if (res.ok) {
        if ((request.op === 'update' || request.op === 'import') && !res.superseded) {
          this.notifyPartitionInvalidated(request.partitionId);
          this.notifyChange();
        } else if (
          request.op === 'schedule' ||
          request.op === 'tick' ||
          request.op === 'verify' ||
          request.op === 'settle'
        ) {
          this.notifyChange();
        }
      }
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'CORE_UNAVAILABLE' || msg === 'TIMEOUT_UNCONFIRMED') {
        return { ok: false, error: msg, code: msg };
      }
      throw err;
    }
  }

  getRecallHost(): Promise<RecallHostState | undefined> {
    return this.callWorker<RecallHostState | undefined>('getRecallHost', []);
  }

  listRecallPartitions(): Promise<RecallPartition[]> {
    return this.callWorker<RecallPartition[]>('listRecallPartitions', []);
  }

  searchPartition(input: SearchPartitionInput) {
    return this.callWorker<StorageResult<SearchPartitionResult>>('searchPartition', [input]);
  }

  async queryBookmarkLiveInsights(input: {
    partitionId: string;
    timeZone: string;
    nowMs?: number;
    expectedAuthorityEpoch?: number;
  }): Promise<BookmarkLiveInsightsSnapshotResult> {
    if (!this.isReady()) {
      return {
        ok: false,
        code: 'CORE_UNAVAILABLE',
        error: '本地数据服务不可用，暂时无法读取或修改统计',
      };
    }
    const nowMs = input.nowMs ?? this.now();
    try {
      const res = await this.callWorker<BookmarkLiveInsightsWorkerResult>(
        'queryBookmarkLiveInsights',
        [
          {
            partitionId: input.partitionId,
            nowMs,
            timeZone: input.timeZone,
            expectedAuthorityEpoch: input.expectedAuthorityEpoch,
          },
        ],
      );
      if (!res.ok) {
        return res;
      }
      return {
        ok: true,
        partitionId: res.partitionId,
        authorityEpoch: res.authorityEpoch,
        partitionRevision: this.getPartitionRevision(res.partitionId),
        summary: res.summary,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'CORE_UNAVAILABLE' || msg === 'TIMEOUT_UNCONFIRMED') {
        return {
          ok: false,
          code: 'CORE_UNAVAILABLE',
          error: '本地数据服务不可用，暂时无法读取或修改统计',
        };
      }
      throw err;
    }
  }

  listReminders(partitionId: string) {
    return this.callWorker<StoredReminderRecord[]>('listReminders', [partitionId]);
  }

  addReminder(record: StoredReminderRecord & { authorityEpoch: number }) {
    return this.callWorker<StorageResult<{ reminderId: string }>>('addReminder', [record]);
  }

  async stageForwardMigration(input: {
    displayHandle: string;
    stableAccountId?: string | null;
    bundle: PartitionMigrationBundle;
    expectedSha256: string;
    canManageRecall?: boolean;
    nowMs?: number;
  }) {
    const res = await this.callWorker<
      StorageResult<{ alreadyCommitted: boolean; ledger: AuthorityLedgerRecord }>
    >('stageForwardMigration', [input]);
    if (!res.ok) return res;
    return { ...res, ledger: redactLedgerRecall(res.ledger)! };
  }

  async abortForwardMigration(partitionId: string, migrationId: string, nowMs?: number) {
    const res = await this.callWorker<{ ok: true; ledger: AuthorityLedgerRecord | null }>(
      'abortForwardMigration',
      [partitionId, migrationId, nowMs],
    );
    return { ...res, ledger: redactLedgerRecall(res.ledger) };
  }

  async commitForwardMigration(input: {
    partitionId: string;
    migrationId: string;
    canManageRecall?: boolean;
    callerStableAccountId?: string | null;
    timeZone?: string;
    nowMs?: number;
  }) {
    const res = await this.callWorker<
      StorageResult<{
        ledger: AuthorityLedgerRecord;
        mergedStats: { bookmarks: number; validFootprints: number; activeReminders: number };
      }>
    >('commitForwardMigration', [
      {
        ...input,
        timeZone: input.timeZone ?? this.timeZone(),
      },
    ]);
    if (!res.ok) return res;
    this.notifyPartitionInvalidated(input.partitionId);
    this.onDataChanged?.();
    return { ...res, ledger: redactLedgerRecall(res.ledger)! };
  }

  async freezeAndExportForReverseMigration(input: {
    partitionId: string;
    migrationId: string;
    canManageRecall?: boolean;
    callerStableAccountId?: string | null;
    nowMs?: number;
  }) {
    const res = await this.callWorker<
      StorageResult<{
        ledger: AuthorityLedgerRecord;
        bundle: PartitionMigrationBundle;
        bundleSha256: string;
      }>
    >('freezeAndExportForReverseMigration', [input]);
    if (!res.ok) return res;
    this.onDataChanged?.();
    return { ...res, ledger: redactLedgerRecall(res.ledger)! };
  }

  async abortReverseMigration(partitionId: string, migrationId: string, nowMs?: number) {
    const res = await this.callWorker<StorageResult<{ ledger: AuthorityLedgerRecord }>>(
      'abortReverseMigration',
      [partitionId, migrationId, nowMs],
    );
    if (!res.ok) return res;
    this.onDataChanged?.();
    return { ...res, ledger: redactLedgerRecall(res.ledger)! };
  }

  async commitReverseMigration(
    partitionId: string,
    migrationId: string,
    nowMs?: number,
    canManageRecall?: boolean,
    callerStableAccountId?: string | null,
  ) {
    const res = await this.callWorker<StorageResult<{ ledger: AuthorityLedgerRecord }>>(
      'commitReverseMigration',
      [partitionId, migrationId, nowMs, canManageRecall, callerStableAccountId],
    );
    if (!res.ok) return res;
    this.notifyPartitionInvalidated(partitionId);
    this.clearPartitionWatches(partitionId);
    this.onDataChanged?.();
    return { ...res, ledger: redactLedgerRecall(res.ledger)! };
  }

  notifyChange() { this.onDataChanged?.(); }
  guiReady() { return this.options.guiReady?.() ?? false; }

  async openRefCard(ctx: VerifiedOpenRefCardContext): Promise<OpenRefCardHostResult> {
    if (!this.guiReady() || !this.options.openRefCard) {
      return {
        ok: false,
        code: 'DESKTOP_GUI_OFFLINE',
        error: '桌面参考窗未运行，未发送',
      };
    }
    return await this.options.openRefCard(ctx);
  }

  now() { return this.options.clock?.() ?? Date.now(); }
  timeZone(): string {
    const custom = this.options.timeZone?.();
    if (typeof custom === 'string' && custom.trim().length > 0) {
      return custom.trim();
    }
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
      return 'UTC';
    }
  }
  private approvalPending = false;

  async requestRecallGrant(
    reqId: string,
    topAuth: AuthRequestToken | undefined,
    rawPayload: unknown,
  ): Promise<SocketRpcResponse> {
    const payloadObj =
      rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
        ? (rawPayload as Record<string, unknown>)
        : undefined;
    const payloadAuth =
      payloadObj?.auth && typeof payloadObj.auth === 'object' && !Array.isArray(payloadObj.auth)
        ? (payloadObj.auth as AuthRequestToken)
        : undefined;

    if (
      topAuth &&
      payloadAuth &&
      (topAuth.pairingId !== payloadAuth.pairingId ||
        topAuth.partitionId !== payloadAuth.partitionId ||
        topAuth.sessionEpoch !== payloadAuth.sessionEpoch ||
        topAuth.authRev !== payloadAuth.authRev)
    ) {
      return { reqId, ok: false, code: 'FORBIDDEN', error: '认证凭据不一致' };
    }
    const auth = topAuth ?? payloadAuth;
    if (!auth) {
      return { reqId, ok: false, code: 'UNPAIRED', error: '未提供配对凭据' };
    }
    if (
      typeof auth.pairingId !== 'string' ||
      auth.pairingId.length === 0 ||
      !isValidPartitionId(auth.partitionId) ||
      typeof auth.sessionEpoch !== 'number' ||
      !Number.isSafeInteger(auth.sessionEpoch) ||
      typeof auth.authRev !== 'number' ||
      !Number.isSafeInteger(auth.authRev) ||
      auth.authRev < 1
    ) {
      return { reqId, ok: false, code: 'INVALID_INPUT', error: '配对凭据格式无效' };
    }
    if (
      payloadObj?.partitionId !== undefined &&
      payloadObj.partitionId !== auth.partitionId
    ) {
      return { reqId, ok: false, code: 'FORBIDDEN', error: '目标分区与配对凭据不匹配' };
    }

    const pairings = await this.listPairings();
    const grant = pairings.find(g => g.pairingId === auth.pairingId);
    if (!grant || grant.revokedAtMs !== null) {
      return { reqId, ok: false, code: 'UNPAIRED', error: '该浏览器配置尚未配对或已被撤销授权' };
    }
    if (grant.partitionId !== auth.partitionId || grant.sessionEpoch !== auth.sessionEpoch) {
      return { reqId, ok: false, code: 'FORBIDDEN', error: '分区或会话纪元不匹配' };
    }
    if (
      !grant.capabilities.includes('read_search') ||
      !grant.capabilities.includes('manage_settings')
    ) {
      return {
        reqId,
        ok: false,
        code: 'FORBIDDEN',
        error: '缺少 read_search 或 manage_settings 基础权限，请在桌面配对管理中检查权限',
      };
    }

    // Standard request matches current `grant.authRev`.
    // Lost-receipt recovery (`auth.authRev < grant.authRev` while `recallManagementGranted === true`)
    // NEVER silently hands out new credentials: it MUST still pass a fresh Desktop confirmation (`isReissue = true`).
    let isReissue: boolean;
    if (auth.authRev === grant.authRev) {
      isReissue = grant.recallManagementGranted === true;
    } else if (auth.authRev < grant.authRev && grant.recallManagementGranted === true) {
      isReissue = true;
    } else {
      return { reqId, ok: false, code: 'FORBIDDEN', error: '授权版本已失效，请重新握手对账' };
    }

    if (this.approvalPending) {
      return { reqId, ok: false, code: 'BUSY', error: '已有待确认的桌面授权请求' };
    }
    this.approvalPending = true;
    try {
      const expectedAuthRev = grant.authRev;
      const proposal: RecallGrantProposal = {
        pairingId: grant.pairingId,
        profileLabel: grant.profileLabel,
        partitionId: grant.partitionId,
        displayHandle: grant.displayHandle,
        stableAccountId: grant.stableAccountId,
        capabilities: grant.capabilities,
        currentAuthRev: expectedAuthRev,
        ...(isReissue ? { isReissue: true } : {}),
      };
      if (!(await this.options.approveRecallGrant?.(proposal))) {
        return { reqId, ok: false, code: 'FORBIDDEN', error: '桌面端拒绝授予那年今日管理权限' };
      }
      const out = await this.grantRecallManagement(grant.pairingId, {
        expectedPartitionId: grant.partitionId,
        expectedSessionEpoch: grant.sessionEpoch,
        expectedAuthRev,
      });
      if (!out.ok) {
        return { reqId, ok: false, code: out.code, error: out.error };
      }
      return { reqId, ok: true, data: out };
    } finally {
      this.approvalPending = false;
    }
  }

  async requestPairing(reqId: string, value: unknown): Promise<SocketRpcResponse> {
    const p = value as Partial<PairingProposal>;
    const handle = typeof p?.incomingHandle === 'string' && handleOf(p.incomingHandle);
    if (!handle || typeof p.profileLabel !== 'string' || !/^[^\p{C}]{1,64}$/u.test(p.profileLabel)
      || !isValidPartitionId(p.requestedPartitionId)) return { reqId, ok: false, code: 'INVALID_INPUT' };
    const capabilities = p.capabilities ?? ['send_ref_card', 'read_search', 'write_bookmarks', 'import_delete'];
    if (!Array.isArray(capabilities) || !capabilities.length || !capabilities.every(c => ALL_PAIRING_CAPABILITIES.includes(c))) {
      return { reqId, ok: false, code: 'INVALID_INPUT' };
    }
    const account = p.incomingStableAccountId;
    if (account != null && (typeof account !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(account))) {
      return { reqId, ok: false, code: 'INVALID_INPUT' };
    }
    if (this.approvalPending) return { reqId, ok: false, code: 'BUSY' };
    this.approvalPending = true;
    try {
      const partitions = await this.listPartitions();
      const preflights = await Promise.all(
        partitions.map(item => this.inspectPartitionRecallPreflight(item.partitionId)),
      );
      const target = partitions.find(item => item.partitionId === p.requestedPartitionId);
      const targetPreflight = preflights.find(
        item => item.ledger?.partitionId === p.requestedPartitionId,
      );
      if (targetPreflight?.recallCorrupted || targetPreflight?.identityConflict) {
        return { reqId, ok: false, code: 'INVALID_INPUT' };
      }
      const targetOwnerId =
        targetPreflight?.effectiveStableAccountId ?? target?.stableAccountId ?? null;
      const renaming = target && handleOf(target.displayHandle) !== handle;
      if (
        (renaming && (p.confirmVerifiedRename !== true || !account || account !== targetOwnerId ||
          target.migrationPhase !== 'IDLE')) ||
        (account && targetOwnerId && account !== targetOwnerId) ||
        (account &&
          preflights.some(
            item =>
              item.ledger?.partitionId !== p.requestedPartitionId &&
              item.effectiveStableAccountId === account,
          ))
      ) {
        return { reqId, ok: false, code: 'FORBIDDEN' };
      }
      const proposal: PairingProposal = {
        profileLabel: p.profileLabel,
        incomingHandle: handle,
        requestedPartitionId: p.requestedPartitionId,
        capabilities: [...capabilities],
        incomingStableAccountId: account,
        existing: target && { displayHandle: target.displayHandle, mode: target.mode },
      };
      if (!(await this.options.approvePairing?.(proposal))) return { reqId, ok: false, code: 'FORBIDDEN' };
      const out = await this.pairProfile({
        profileLabel: proposal.profileLabel,
        incomingHandle: proposal.incomingHandle,
        incomingStableAccountId: proposal.incomingStableAccountId,
        requestedPartitionId: proposal.requestedPartitionId,
        capabilities: proposal.capabilities,
        recallManagementGranted: false,
        explicitConfirmPartitionId: proposal.requestedPartitionId,
        confirmedMode: target?.mode ?? null,
        ...(renaming ? { confirmedPreviousHandle: target.displayHandle } : {}),
        nowMs: this.now(),
      });
      if (!out.ok) return { reqId, ok: false, code: out.code, error: out.error };
      return {
        reqId,
        ok: true,
        data: {
          ...out,
          ledger: redactLedgerRecall(out.ledger)!,
        },
      };
    } finally {
      this.approvalPending = false;
    }
  }

  mediaBatch(pairingId: string, input: unknown) {
    return this.callWorker<StorageResult<Record<string, unknown>>>('mediaBatch', [pairingId, input]);
  }

  async transfer(op: string, input: unknown) {
    const res = await this.callWorker<StorageResult<Record<string, unknown>>>('transfer', [op, input]);
    if (res.ok && op === 'core.reverseMigrateFreezeAndExport') {
      this.onDataChanged?.();
    }
    if (res.ok && 'ledger' in res) {
      return {
        ...res,
        ledger: redactLedgerRecall(res.ledger as AuthorityLedgerRecord | null),
      };
    }
    return res;
  }

  claimMigration(token: AuthRequestToken, id: string, direction: string, create: boolean) {
    return this.callWorker<boolean>('claimMigration', [token.partitionId, id, token.pairingId, direction, create]);
  }

  migrationStatus(token: AuthRequestToken, id: string) {
    return this.callWorker<{ direction: string; epoch: number | null } | null>('migrationStatus', [token.partitionId, id, token.pairingId]);
  }

  private stopping?: Promise<void>;
  stop() {
    return this.stopping ??= this.shutdown().finally(() => { this.stopping = undefined; });
  }

  private async shutdown(): Promise<void> {
    if (!this.lockHandle) return;
    this.started = false;
    await this.restarting;
    for (const sock of this.peers) {
      sock.destroy();
    }
    this.peers.clear();
    this.peerWatches.clear();

    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>(resolve => srv.close(() => resolve()));
    }
    await rm(this.socketPath, { force: true }).catch(() => {});
    await rm(this.endpointManifestPath, { force: true }).catch(() => {});

    if (this.worker) {
      const w = this.worker;
      this.worker = null;
      try {
        await this.callWorkerOn(w, 'close', []);
      } catch {
        /* ignore worker close error */
      }
      await w.terminate();
    }

    if (this.lockHandle) {
      const lh = this.lockHandle;
      this.lockHandle = null;
      const current = await stat(this.lockPath).catch(() => null);
      if (current && current.ino === (await lh.stat()).ino) {
        await rm(this.lockPath, { force: true }).catch(() => {});
      }
      await lh.close().catch(() => {});
    }
  }

  private callWorkerOn(w: Worker, method: string, params: unknown[]): Promise<unknown> {
    this.reqSeq += 1;
    const id = this.reqSeq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingWorkerCalls.delete(id);
        if (method !== 'close') void w.terminate();
        reject(new Error(method === 'close' ? 'WORKER_CLOSE_TIMEOUT' : 'TIMEOUT_UNCONFIRMED'));
      }, method === 'close' ? 1500 : this.options.workerCallTimeoutMs ?? 15000);
      this.pendingWorkerCalls.set(id, {
        resolve: v => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: e => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try { w.postMessage({ id, method, params }); }
      catch (error) {
        clearTimeout(timer);
        this.pendingWorkerCalls.delete(id);
        reject(error);
      }
    });
  }
}

export async function readSocketPathFromUserData(userDataDir: string): Promise<string> {
  try {
    const raw = await readFile(join(userDataDir, 'core-endpoint.json'), 'utf8');
    const parsed = JSON.parse(raw) as Partial<CoreEndpointManifest>;
    if (typeof parsed.socketPath === 'string' && parsed.socketPath.length > 0) {
      return parsed.socketPath;
    }
  } catch {
    /* fallback to default */
  }
  return resolveSafeSocketPath(userDataDir);
}
