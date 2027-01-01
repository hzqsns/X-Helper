import type { ChangeBookmark, DeleteBookmark } from './useBookmarkActions';
import { type LibrarySearchProps } from './useLibrarySearch';
import type {
  DesktopBookmarkLiveInsightsOutput,
  DesktopInsightsQueryInput,
  DesktopPreferencesState,
  DesktopWorkbenchSection,
} from '../../ipc/registry';
import type {
  PartitionSummary,
  RecallPort,
  SearchResultRow,
  SyntheticKnowledgeRecord,
} from '@xh/contracts';

export type LibraryCategory = 'bookmarks' | 'footprints' | 'timeline';

export interface WorkbenchDiagnosticsSnapshot {
  diagnosticsEnabled: boolean;
  appColdStartReadyMs: number | null;
  idleEvictionCount: number;
  byKind: {
    cold_first: { attempts: number; succeeded: number; p50Ms: number | null; p95Ms: number | null };
    warm_hidden: { attempts: number; succeeded: number; p50Ms: number | null; p95Ms: number | null };
    rebuilt_after_destroy: { attempts: number; succeeded: number; p50Ms: number | null; p95Ms: number | null };
  };
}

export interface DesktopWorkbenchViewProps extends LibrarySearchProps {
  prefs: DesktopPreferencesState;
  partitions: readonly PartitionSummary[];
  records: readonly SyntheticKnowledgeRecord[];
  selectedPartitionId: string | null;
  storageStatus?: 'ready' | 'unmigrated_sample' | 'core_unavailable';
  queryInsights?: (input: DesktopInsightsQueryInput) => Promise<DesktopBookmarkLiveInsightsOutput>;
  recallPort?: RecallPort;
  recallInvalidationSeq?: number;
  recallNotice?: string | null;
  onDismissRecallNotice?: () => Promise<void> | void;
  nowMs?: number;
  metrics?: WorkbenchDiagnosticsSnapshot;
  activeReferenceSummary?: { cardId: string; sourceDisplayHandle: string } | null;
  onSelectPartition: (partitionId: string | null) => void;
  onChangeTheme: (theme: 'light' | 'dark') => Promise<void>;
  onChangeShortcut: (shortcut: string) => Promise<{
    ok: boolean;
    error?: string;
    activeShortcut?: string | null;
    rolledBack?: boolean;
  }>;
  onToggleSimulatedPairing: () => Promise<void>;
  onToggleDiagnostics?: (enabled: boolean) => Promise<void>;
  onClearDiagnostics?: () => Promise<void>;
  onSummonPalette: () => Promise<void>;
  onPinReferenceCard: (row: SearchResultRow) => Promise<void>;
  onCopyText?: (text: string) => Promise<void>;
  onOpenExternal?: (url: string) => Promise<{ ok: boolean; error?: string }>;
  onUpdateBookmarkStatus?: ChangeBookmark;
  onDeleteBookmark?: DeleteBookmark;
  activeSection?: DesktopWorkbenchSection;
}
