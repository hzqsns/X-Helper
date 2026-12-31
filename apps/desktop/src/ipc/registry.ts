import type {
  PartitionSearchOutput,
  PartitionSummary,
  SearchBookmarkFilter,
  SearchResultRow,
  SearchScope,
  SyntheticKnowledgeRecord,
} from '@xh/contracts';

export type WakeupTriggerSource =
  | 'global_shortcut'
  | 'tray_menu'
  | 'workbench_ui'
  | 'ipc_test';

export type WakeupLatencyKind =
  | 'cold_first'
  | 'warm_hidden'
  | 'rebuilt_after_destroy';

export type WakeupFailureReason = 'timeout' | 'cancelled' | 'superseded';

export interface WakeupBucketStats {
  attempts: number;
  succeeded: number;
  failed: {
    timeout: number;
    cancelled: number;
    superseded: number;
  };
  samplesMs: readonly number[];
  lastMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
}

export interface WakeupSourceSummary {
  attempts: number;
  succeeded: number;
  failedTotal: number;
  lastMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
}

export interface ReferenceCardSummary {
  cardId: string;
  sourcePartitionId: string;
  sourceDisplayHandle: string;
}

export interface PaletteWindowSessionState {
  paletteInstanceId: number;
  wakeupNonce: number;
  initialQueryBuffer: string;
}

export interface DesktopRuntimeMetrics {
  diagnosticsEnabled: boolean;
  appColdStartReadyMs: number | null;
  /** Backwards-compatible shortcuts mapped from `byKind` when diagnostics are enabled. */
  coldFirstWakeupMs: number | null;
  warmWakeupCount: number;
  lastWarmWakeupMs: number | null;
  warmWakeupMedianMs: number | null;
  rebuiltWakeupMedianMs: number | null;
  byKind: Record<WakeupLatencyKind, WakeupBucketStats>;
  bySource: Record<WakeupTriggerSource, WakeupSourceSummary>;
  idleEvictionDelayMs: number;
  idleEvictionCount: number;
  paletteInstanceId: number;
  paletteRendererAlive: boolean;
  referenceRendererAlive: boolean;
  workbenchRendererAlive: boolean;
  referenceWindowVisible: boolean;
  paletteWindowVisible: boolean;
}

export interface DesktopBootstrapState {
  prefs: DesktopPreferencesState;
  selectedPartitionId: string | null;
  storageStatus: 'ready' | 'unmigrated_sample' | 'core_unavailable';
  partitions: readonly PartitionSummary[];
  revision: number;
  records: readonly SyntheticKnowledgeRecord[];
  /** Non-content metadata safe for Tray / Workbench / Palette. */
  activeReferenceSummary: ReferenceCardSummary | null;
  /** Strictly populated ONLY for ReferenceWindow itself; ALWAYS null for other windows! */
  activeReferenceCard: ReferenceCardData | null;
  /** Strictly populated ONLY for PaletteWindow itself. */
  paletteSession: PaletteWindowSessionState | null;
  navigationSeq: number;
  activeWorkbenchSection: 'library' | 'settings';
  wakeupNonce: number;
  clockNowMs?: number;
  metrics: DesktopRuntimeMetrics;
}

export interface ShortcutUpdateResult {
  ok: boolean;
  error?: string;
  activeShortcut: string | null;
  rolledBack: boolean;
  state: DesktopBootstrapState;
}

export interface PaletteFocusReceiptResult {
  accepted: boolean;
  reason?: string;
}

export interface XHelperDesktopBridge {
  searchPartition: (input: {
    partitionId: string;
    query: string;
    querySeq: number;
    scope?: SearchScope;
    bookmarkFilter?: SearchBookmarkFilter;
  }) => Promise<PartitionSearchOutput>;
  getBootstrapState: () => Promise<DesktopBootstrapState>;
  selectPartition: (partitionId: string | null) => Promise<DesktopBootstrapState>;
  setTheme: (theme: 'light' | 'dark') => Promise<DesktopBootstrapState>;
  setShortcut: (shortcut: string) => Promise<ShortcutUpdateResult>;
  toggleSimulatedPairing: () => Promise<DesktopBootstrapState>;
  copyText: (text: string) => Promise<void>;
  openExternalHttps: (url: string) => Promise<{ ok: boolean; error?: string }>;
  summonPalette: (source?: 'workbench_ui' | 'ipc_test') => Promise<void>;
  dismissPalette: (reason: 'copy_complete' | 'escape_cancel') => Promise<void>;
  pinReferenceCard: (row: SearchResultRow) => Promise<DesktopBootstrapState>;
  saveReferenceCard: (input: {
    cardId: string;
    confirmCrossPartition?: boolean;
  }) => Promise<{
    ok: boolean;
    requiresConfirm?: boolean;
    savedHandle?: string;
    error?: string;
    state: DesktopBootstrapState;
  }>;
  closeReferenceCard: (cardId: string) => Promise<DesktopBootstrapState>;
  updateBookmarkStatus: (params: {
    partitionId: string;
    postId: string;
    saveId?: string;
    status: 'unread' | 'read' | 'archived';
  }) => Promise<{ ok: boolean; error?: string; state: DesktopBootstrapState }>;
  openWorkbenchSection: (section: 'library' | 'settings') => Promise<void>;
  reportPaletteInputFocused: (payload: {
    wakeupNonce: number;
    paletteInstanceId: number;
  }) => Promise<PaletteFocusReceiptResult>;
  setDiagnosticsEnabled: (enabled: boolean) => Promise<DesktopBootstrapState>;
  clearDiagnostics: () => Promise<DesktopBootstrapState>;
  getDiagnosticsMetrics: () => Promise<DesktopRuntimeMetrics>;
  onStateUpdate: (listener: (state: DesktopBootstrapState) => void) => () => void;
}

export interface ReferenceCardData {
  cardId: string;
  sourcePartitionId: string;
  sourceDisplayHandle: string;
  originPairingId?: string;
  row: SearchResultRow;
}

export interface DesktopPreferencesState {
  theme: 'light' | 'dark';
  shortcut: string;
  shortcutRegistered: boolean;
  shortcutError: string | null;
  launchAtLogin: boolean;
  simulatedPairingState: 'unpaired_sample' | 'paired_simulated_idle';
}
