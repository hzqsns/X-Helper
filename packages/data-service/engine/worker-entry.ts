import { parentPort, workerData } from 'node:worker_threads';
import { SqliteCoreEngine } from './database';
import type { WorkerInitConfig, WorkerRequestEnvelope, WorkerResponseEnvelope } from './models';

// Entrypoint when spawned via `new Worker(workerScriptPath, { workerData })`
if (parentPort && workerData && typeof workerData === 'object' && 'dbPath' in workerData) {
  let engine: SqliteCoreEngine | null = null;
  try {
    engine = new SqliteCoreEngine(workerData as WorkerInitConfig);
    parentPort.postMessage({ type: 'ready', runtime: engine.getRuntimeInfo() });
  } catch (err) {
    parentPort.postMessage({
      type: 'init_error',
      error: err instanceof Error ? err.message : String(err),
    });
  }

  if (!engine) throw new Error("CORE_ENGINE_NOT_INITIALIZED");
  const methods = {
    mediaBatch: engine.mediaBatch,
    transfer: engine.transfer,
    getAuthorityState: engine.getAuthorityState,
    listPartitions: engine.listPartitions,
    ensurePartition: engine.ensurePartition,
    listPairings: engine.listPairings,
    pairProfile: engine.pairProfile,
    revokePairing: engine.revokePairing,
    grantRecallManagement: engine.grantRecallManagement,
    revokeRecallManagement: engine.revokeRecallManagement,
    verifyAuth: engine.verifyAuth,
    getBookmark: engine.getBookmark,
    getAppliedMutation: engine.reconcileBookmarkMutation,
    getAppliedRecallMutation: engine.getAppliedRecallMutation,
    bookmarkUpsert: engine.bookmarkUpsert,
    bookmarkUpdateState: engine.bookmarkUpdateState,
    bookmarkDelete: engine.bookmarkDelete,
    listReminders: engine.listReminders,
    addReminder: engine.addReminder,
    storeMediaAsset: engine.storeMediaAsset,
    footprintRecord: engine.footprintRecord,
    footprintControl: engine.footprintControl,
    timelineImportBatch: engine.timelineImportBatch,
    recall: engine.recall,
    getRecallHost: engine.getRecallHost,
    inspectPartitionRecallPreflight: engine.inspectPartitionRecallPreflight,
    listRecallPartitions: engine.listRecallPartitions,
    queryBookmarkLiveInsights: engine.queryBookmarkLiveInsights,
    searchPartition: engine.searchPartition,
    stageForwardMigration: engine.stageForwardMigration,
    abortForwardMigration: engine.abortForwardMigration,
    commitForwardMigration: engine.commitForwardMigration,
    freezeAndExportForReverseMigration: engine.freezeAndExportForReverseMigration,
    abortReverseMigration: engine.abortReverseMigration,
    commitReverseMigration: engine.commitReverseMigration,
    close: engine.close,
    cancelUncommitted: engine.cancelUncommitted,
    claimMigration: engine.claimMigration,
    migrationStatus: engine.migrationStatus,
  };
  parentPort.on('message', (msg: WorkerRequestEnvelope) => {
    if (!engine) {
      parentPort?.postMessage({
        id: msg.id,
        ok: false,
        error: 'CORE_ENGINE_NOT_INITIALIZED',
      } satisfies WorkerResponseEnvelope);
      return;
    }
    try {
      if (!Object.hasOwn(methods, msg.method) || !Array.isArray(msg.params)) {
        throw new Error('INVALID_WORKER_METHOD');
      }
      const result: unknown = Reflect.apply(methods[msg.method as keyof typeof methods], engine, msg.params);
      parentPort?.postMessage({ id: msg.id, ok: true, result } satisfies WorkerResponseEnvelope);
    } catch (err) {
      parentPort?.postMessage({
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      } satisfies WorkerResponseEnvelope);
    }
  });
}
