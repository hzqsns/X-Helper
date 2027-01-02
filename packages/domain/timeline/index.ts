import type { StoredTimelineRecord, TimelineImportBatchInput } from '@xh/contracts';

export function mergeTimelineContent(
  existing: Pick<StoredTimelineRecord, 'text' | 'isExcerpt' | 'externalLinks' | 'codeSnippet'>,
  incoming: TimelineImportBatchInput['posts'][number],
) {
  const keepText = (!existing.isExcerpt && Boolean(incoming.isExcerpt)) ||
    (existing.isExcerpt === Boolean(incoming.isExcerpt) && existing.text.length >= incoming.text.length);
  const links = new Map(existing.externalLinks.map(link => [link.url, link]));
  for (const link of incoming.externalLinks) if (!links.has(link.url)) links.set(link.url, link);
  if (keepText && links.size === existing.externalLinks.length && (existing.codeSnippet || !incoming.codeSnippet)) return null;
  return {
    text: keepText ? existing.text : incoming.text,
    isExcerpt: keepText ? existing.isExcerpt : Boolean(incoming.isExcerpt),
    codeSnippet: existing.codeSnippet ?? incoming.codeSnippet,
    externalLinks: [...links.values()],
  };
}

export {
  DEFAULT_RECALL_PAGE_LIMIT,
  MAX_RECALL_PAGE_LIMIT,
  canAppendRecallPage,
  classifySelfOriginalPost,
  compareRecallItems,
  daysInGregorianMonth,
  evaluateHiddenRecallView,
  evaluateOnThisDayRecall,
  findVisibleRecallPostDetail,
  formatCivilDateAtUtcOffset,
  groupRecallItemsByYear,
  isGregorianLeapYear,
  isTrustedTimelineSource,
  isValidGregorianDate,
  isValidMonthDay,
  mergeRecallCandidatePost,
  mergeRecallTimelineBatch,
  normalizePublishedAtMs,
  parseGregorianDate,
  resolvePartitionSelfThreads,
  type ParsedGregorianDate,
  type RecallCandidatePost,
  type RecallEmptyReason,
  type RecallErrorCode,
  type RecallEvaluateInput,
  type RecallEvaluationData,
  type RecallHiddenDateSummary,
  type RecallHiddenViewData,
  type RecallPostItem,
  type RecallQueryScope,
  type RecallResult,
  type RecallSuppressionRules,
  type RecallYearGroup,
  type RecallYearSummary,
  type SelfOriginalPostKind,
  type SelfPostClassificationContext,
  type SelfPostClassificationInput,
  type SelfPostClassificationVerdict,
  type SelfPostExclusionReason,
  type TimelinePostSource,
} from './recall';
export * from './archive';
export * from './service';
export * from './delivery';
export {
  hasRecallManagementGrant,
  mergeMigratedTimelineRecords,
  migrationRequiresRecallGrant,
  resolveMigratedRecallState,
  verifyMigrationRecallIntegrity,
  type MigrationRecallIntegrityInput,
  type MigrationRecallIntegrityResult,
} from '../migration';
