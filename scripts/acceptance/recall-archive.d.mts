import type { ReadRecallArchiveLimits } from '../../packages/ui/recall/archive-files';

export type RecallArchiveInputKind = 'zip' | 'directory' | 'none';
export type RecallArchiveStatus = 'PASS' | 'FAIL';

export interface RecallArchiveCounts {
  readonly shardFiles: number;
  readonly rawTweets: number;
  readonly acceptedPosts: number;
  readonly selfOriginalPosts: number;
  readonly selfThreadPosts: number;
  readonly selfQuotePosts: number;
  readonly deduplicatedTweets: number;
  readonly rejectedTweets: number;
  readonly rejectedMalformed: number;
  readonly rejectedForeignAuthor: number;
  readonly rejectedInvalidDate: number;
  readonly rejectedPureRepost: number;
  readonly rejectedReplyToOther: number;
  readonly rejectedUnconfirmedReply: number;
  readonly batchCount: number;
  readonly reimportAdded: number;
  readonly reimportMutated: number;
  readonly recallYears: number;
  readonly recallPosts: number;
  readonly recallPages: number;
}

export interface RecallArchiveAcceptanceReport {
  readonly status: RecallArchiveStatus;
  readonly code: string;
  readonly inputKind: RecallArchiveInputKind;
  readonly counts: RecallArchiveCounts;
}

export interface RecallArchiveAcceptanceOptions {
  readonly inputPath: string;
  readonly date?: string;
  readonly monthDay?: string;
  readonly timeZone?: string;
  readonly nowMs?: number;
  readonly limits?: ReadRecallArchiveLimits;
}

export interface ParsedRecallArchiveCliArgs {
  readonly inputPath: string;
  readonly date?: string;
  readonly monthDay?: string;
  readonly timeZone?: string;
}

export const RECALL_ARCHIVE_COUNT_KEYS: readonly (keyof RecallArchiveCounts)[];
export const ALLOWED_RECALL_ARCHIVE_CODES: ReadonlySet<string>;

export function sanitizeRecallArchiveReport(raw: unknown): RecallArchiveAcceptanceReport;
export function formatRecallArchiveReport(raw: unknown): string;
export function parseRecallArchiveCliArgs(argv: readonly string[]): ParsedRecallArchiveCliArgs;
export function runRecallArchiveAcceptance(
  options: RecallArchiveAcceptanceOptions,
): Promise<RecallArchiveAcceptanceReport>;
export function runRecallArchiveCli(
  argv: readonly string[],
): Promise<RecallArchiveAcceptanceReport>;
