import { isAllowed } from '../ipc/roles';
import { contextBridge, ipcRenderer } from 'electron';
import type { SearchResultRow } from '@xh/contracts';
import type { DesktopBootstrapState, XHelperDesktopBridge } from '../ipc/registry';

const bridge: XHelperDesktopBridge = {
  searchPartition: input => ipcRenderer.invoke('xh:searchPartition', input),
  getBookmarkLiveInsights: input => ipcRenderer.invoke('xh:getBookmarkLiveInsights', input),
  getBootstrapState: () => ipcRenderer.invoke('xh:getBootstrapState'),
  selectPartition: (partitionId: string | null) =>
    ipcRenderer.invoke('xh:selectPartition', partitionId),
  setTheme: (theme: 'light' | 'dark') => ipcRenderer.invoke('xh:setTheme', theme),
  setShortcut: (shortcut: string) => ipcRenderer.invoke('xh:setShortcut', shortcut),
  toggleSimulatedPairing: () => ipcRenderer.invoke('xh:toggleSimulatedPairing'),
  copyText: (text: string) => ipcRenderer.invoke('xh:copyText', text),
  openExternalHttps: (url: string) => ipcRenderer.invoke('xh:openExternalHttps', url),
  summonPalette: (source?: 'workbench_ui' | 'ipc_test') =>
    ipcRenderer.invoke('xh:summonPalette', source),
  dismissPalette: (reason: 'copy_complete' | 'escape_cancel') =>
    ipcRenderer.invoke('xh:dismissPalette', reason),
  pinReferenceCard: (row: SearchResultRow) => ipcRenderer.invoke('xh:pinReferenceCard', row),
  saveReferenceCard: input => ipcRenderer.invoke('xh:saveReferenceCard', input),
  closeReferenceCard: (cardId: string) => ipcRenderer.invoke('xh:closeReferenceCard', cardId),
  updateBookmarkStatus: params => ipcRenderer.invoke('xh:updateBookmarkStatus', params),
  openWorkbenchSection: (section: 'library' | 'settings') =>
    ipcRenderer.invoke('xh:openWorkbenchSection', section),
  reportPaletteInputFocused: payload =>
    ipcRenderer.invoke('xh:reportPaletteInputFocused', payload),
  setDiagnosticsEnabled: (enabled: boolean) =>
    ipcRenderer.invoke('xh:setDiagnosticsEnabled', enabled),
  clearDiagnostics: () => ipcRenderer.invoke('xh:clearDiagnostics'),
  getDiagnosticsMetrics: () => ipcRenderer.invoke('xh:getDiagnosticsMetrics'),
  onStateUpdate: (listener: (state: DesktopBootstrapState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, nextState: DesktopBootstrapState) => {
      listener(nextState);
    };
    ipcRenderer.on('xh:state', handler);
    return () => {
      ipcRenderer.removeListener('xh:state', handler);
    };
  },
};

const role = process.argv.find(arg => arg.startsWith('--xh-role='))?.slice(10);
if (role === 'palette' || role === 'workbench' || role === 'reference') {
  contextBridge.exposeInMainWorld('xhelperDesktop', Object.fromEntries(
    Object.entries(bridge).filter(([name]) => isAllowed(role, name)),
  ));
}
