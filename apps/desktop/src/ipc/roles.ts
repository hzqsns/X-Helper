import type { XHelperDesktopBridge } from './registry';

export type Role = 'palette' | 'workbench' | 'reference';
const shared = ['getBootstrapState', 'onStateUpdate', 'copyText'] as const;
export const allowed: Record<Role, readonly (keyof XHelperDesktopBridge)[]> = {
  palette: [...shared, 'searchPartition', 'selectPartition', 'openExternalHttps', 'dismissPalette', 'pinReferenceCard',
    'updateBookmarkStatus', 'openWorkbenchSection', 'reportPaletteInputFocused'],
  reference: [...shared, 'closeReferenceCard', 'saveReferenceCard'],
  workbench: [...shared, 'searchPartition', 'getBookmarkLiveInsights', 'listRecallPartitions', 'runRecall',
    'grantRecallManagement', 'requestRecallNotificationPermission', 'clearRecallNotice', 'selectPartition',
    'setTheme', 'setShortcut', 'toggleSimulatedPairing', 'openExternalHttps', 'summonPalette', 'pinReferenceCard',
    'updateBookmarkStatus', 'deleteBookmark', 'setDiagnosticsEnabled', 'clearDiagnostics', 'getDiagnosticsMetrics'],
};

export function isAllowed(role: Role, name: string) {
  return allowed[role].some(key => key === name);
}
