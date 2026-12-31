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

export * from './recall';
