import {
  isRecallRequest,
  isValidPartitionId,
  isValidPostId,
  isValidSearchBookmarkFilter,
  isValidSearchScope,
} from '@xh/contracts';

export function validArgument(name: string, v: unknown): boolean {
  const obj = v as Record<string, unknown> | null;
  switch (name) {
    case 'getBootstrapState': case 'toggleSimulatedPairing': case 'clearDiagnostics':
    case 'getDiagnosticsMetrics': case 'listRecallPartitions':
    case 'requestRecallNotificationPermission': case 'clearRecallNotice':
      return v === undefined;
    case 'grantRecallManagement':
      return isValidPartitionId(v);
    case 'runRecall':
      return (
        isRecallRequest(v) &&
        v.op !== 'tick' &&
        v.op !== 'verify' &&
        v.op !== 'settle' &&
        v.op !== 'click' &&
        v.token === undefined &&
        v.outcome === undefined
      );
    case 'setDiagnosticsEnabled': return typeof v === 'boolean';
    case 'searchPartition':
      return isValidPartitionId(obj?.partitionId) &&
        typeof obj?.query === 'string' &&
        obj.query.length <= 1024 &&
        Number.isSafeInteger(obj.querySeq) &&
        isValidSearchScope(obj.scope) &&
        isValidSearchBookmarkFilter(obj.bookmarkFilter);
    case 'getBookmarkLiveInsights':
      return v !== null &&
        typeof v === 'object' &&
        !Array.isArray(v) &&
        Object.keys(obj!).every(k => k === 'partitionId' || k === 'querySeq') &&
        isValidPartitionId(obj?.partitionId) &&
        typeof obj?.querySeq === 'number' &&
        Number.isSafeInteger(obj.querySeq) &&
        obj.querySeq >= 0;
    case 'setTheme': return v === 'light' || v === 'dark';
    case 'setShortcut': return typeof v === 'string' && v.length <= 64;
    case 'selectPartition': return v === null || isValidPartitionId(v);
    case 'copyText': return typeof v === 'string' && v.length <= 64000;
    case 'openExternalHttps': return typeof v === 'string' && v.length <= 2048;
    case 'closeReferenceCard': return typeof v === 'string' && v.length > 0 && v.length <= 256;
    case 'saveReferenceCard':
      return typeof obj?.cardId === 'string' && obj.cardId.length > 0 && obj.cardId.length <= 256 &&
        (obj.confirmCrossPartition === undefined || typeof obj.confirmCrossPartition === 'boolean');
    case 'openWorkbenchSection': return v === 'library' || v === 'settings' || v === 'recall';
    case 'summonPalette': return v === undefined || v === 'workbench_ui' || v === 'ipc_test';
    case 'dismissPalette': return v === 'copy_complete' || v === 'escape_cancel';
    case 'reportPaletteInputFocused':
      return Number.isSafeInteger(obj?.wakeupNonce) && Number.isSafeInteger(obj?.paletteInstanceId);
    case 'updateBookmarkStatus': return isValidPartitionId(obj?.partitionId) && isValidPostId(obj?.postId) &&
      (obj?.status === 'read' || obj?.status === 'unread' || obj?.status === 'archived');
    case 'pinReferenceCard':
      return isValidPartitionId(obj?.partitionId) && isValidPostId(obj?.postId) && typeof obj?.text === 'string' &&
        obj.text.length <= 64000 && typeof obj.authorHandle === 'string' && typeof obj.postUrl === 'string' &&
        Array.isArray(obj.externalLinks) && obj.externalLinks.length <= 64 && obj.externalLinks.every(l =>
          typeof l?.url === 'string' && typeof l?.label === 'string') && !!obj.memoryBadges;
    default: return false;
  }
}
