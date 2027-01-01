import { openAsBlob, realpathSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ACCEPTANCE_PARTITION_ID = 'part_recall_archive_ro';
const SHARD_CANDIDATE_RE = /^(?:account|tweets?|tweets?-part\d+)\.js$/i;
const SAFE_SINGLE_BASENAME_RE = /^[A-Za-z0-9._-]+$/;
const FIXED_OFFSET_TZ_RE = /^(?:UTC)?([+-])(\d{1,2})(?::?(\d{2}))?$/i;
const IGNORED_FS_NAMES = new Set(['.DS_Store', 'Thumbs.db', '__MACOSX']);

export const RECALL_ARCHIVE_COUNT_KEYS = Object.freeze([
  'shardFiles',
  'rawTweets',
  'acceptedPosts',
  'selfOriginalPosts',
  'selfThreadPosts',
  'selfQuotePosts',
  'deduplicatedTweets',
  'rejectedTweets',
  'rejectedMalformed',
  'rejectedForeignAuthor',
  'rejectedInvalidDate',
  'rejectedPureRepost',
  'rejectedReplyToOther',
  'rejectedUnconfirmedReply',
  'batchCount',
  'reimportAdded',
  'reimportMutated',
  'recallYears',
  'recallPosts',
  'recallPages',
]);

export const ALLOWED_RECALL_ARCHIVE_CODES = Object.freeze(
  new Set([
    'OK',
    'MISSING_INPUT',
    'MULTIPLE_INPUTS',
    'INVALID_ARGS',
    'INVALID_LOCAL_DATE',
    'INVALID_MONTH_DAY',
    'INVALID_TIME_ZONE',
    'CONFLICTING_DATE_ARGS',
    'INPUT_NOT_FOUND',
    'INPUT_ACCESS_DENIED',
    'INPUT_READ_FAILED',
    'EMPTY_ARCHIVE_INPUT',
    'INVALID_FILE_INPUT',
    'INVALID_LIMIT_CONFIG',
    'MIXED_ARCHIVE_INPUT',
    'UNSAFE_ARCHIVE_PATH',
    'UNSAFE_ARCHIVE_ENTRY',
    'AMBIGUOUS_ARCHIVE_LAYOUT',
    'INVALID_ARCHIVE_LAYOUT',
    'INVALID_ARCHIVE_FILE_NAME',
    'DUPLICATE_ARCHIVE_FILE',
    'ARCHIVE_LIMIT_EXCEEDED',
    'ZIP_BOMB_DETECTED',
    'INVALID_ZIP_FORMAT',
    'CORRUPT_ZIP_ENTRY',
    'ENCRYPTED_ARCHIVE_UNSUPPORTED',
    'UNSUPPORTED_ZIP_FEATURE',
    'UNSUPPORTED_COMPRESSION_METHOD',
    'INVALID_ARCHIVE_ENCODING',
    'MISSING_ACCOUNT_FILE',
    'MISSING_TWEETS_FILE',
    'UNKNOWN_ARCHIVE_FILE',
    'INVALID_ARCHIVE_WRAPPER',
    'INVALID_ARCHIVE_JSON',
    'INVALID_ACCOUNT_SCHEMA',
    'PARTITION_REQUIRED',
    'INVALID_PARTITION',
    'INVALID_OWNER_ACCOUNT_ID',
    'INVALID_DATE_STRATEGY',
    'INVALID_BATCH_SIZE',
    'ACCOUNT_MISMATCH',
    'INVALID_YEAR_FILTER',
    'INVALID_POST_ID',
    'INVALID_LIMIT',
    'INVALID_CURSOR',
    'STALE_CURSOR',
    'POST_NOT_VISIBLE',
    'REIMPORT_DRIFT',
    'INVARIANT_MISMATCH',
    'RUNTIME_BUNDLE_FAILED',
    'INTERNAL_ERROR',
  ]),
);

class AcceptanceFailure extends Error {
  constructor(code, inputKind = 'none') {
    super(code);
    this.name = 'AcceptanceFailure';
    this.code = code;
    this.inputKind = inputKind;
  }
}

function createZeroCounts() {
  const counts = {};
  for (const key of RECALL_ARCHIVE_COUNT_KEYS) {
    counts[key] = 0;
  }
  return counts;
}

export function sanitizeRecallArchiveReport(raw) {
  const status = raw?.status === 'PASS' ? 'PASS' : 'FAIL';
  const rawCode = typeof raw?.code === 'string' ? raw.code : 'INTERNAL_ERROR';
  const code =
    status === 'PASS'
      ? 'OK'
      : ALLOWED_RECALL_ARCHIVE_CODES.has(rawCode) && rawCode !== 'OK'
        ? rawCode
        : 'INTERNAL_ERROR';
  const inputKind =
    raw?.inputKind === 'zip' || raw?.inputKind === 'directory' ? raw.inputKind : 'none';
  const counts = createZeroCounts();
  const sourceCounts = raw?.counts;
  if (sourceCounts && typeof sourceCounts === 'object') {
    for (const key of RECALL_ARCHIVE_COUNT_KEYS) {
      const value = sourceCounts[key];
      counts[key] =
        typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
    }
  }
  return { status, code, inputKind, counts };
}

export function formatRecallArchiveReport(raw) {
  return JSON.stringify(sanitizeRecallArchiveReport(raw));
}

let cachedRuntimePromise = null;

async function loadRecallArchiveRuntime() {
  if (!cachedRuntimePromise) {
    cachedRuntimePromise = (async () => {
      const entrySource = `
        export {
          DEFAULT_MAX_ARCHIVE_INPUT_FILES,
          RecallArchiveError,
          readRecallArchive,
        } from './packages/ui/recall/archive-files';
        export {
          DEFAULT_RECALL_PAGE_LIMIT,
          MAX_ARCHIVE_IMPORT_BATCH_SIZE,
          canAppendRecallPage,
          compareRecallItems,
          createDefaultRecallState,
          evaluateOnThisDayRecall,
          formatCivilDateAtUtcOffset,
          isGregorianLeapYear,
          isValidMonthDay,
          mergeRecallRecord,
          mergeRecallTimelineBatch,
          parseGregorianDate,
          parseOfficialXArchive,
          resolveRecallLocalDate,
          runRecallCommand,
        } from '@xh/domain/timeline';
      `;
      let bundled;
      try {
        bundled = await build({
          stdin: {
            contents: entrySource,
            resolveDir: REPO_ROOT,
            loader: 'ts',
          },
          tsconfig: join(REPO_ROOT, 'tsconfig.base.json'),
          bundle: true,
          platform: 'node',
          format: 'esm',
          target: 'node22',
          write: false,
          logLevel: 'silent',
        });
      } catch {
        cachedRuntimePromise = null;
        throw new AcceptanceFailure('RUNTIME_BUNDLE_FAILED');
      }
      const code = bundled.outputFiles?.[0]?.text;
      if (!code) {
        cachedRuntimePromise = null;
        throw new AcceptanceFailure('RUNTIME_BUNDLE_FAILED');
      }
      const moduleUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
      return import(moduleUrl);
    })();
  }
  return cachedRuntimePromise;
}

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isIgnoredFsEntryName(name) {
  return IGNORED_FS_NAMES.has(name) || name.startsWith('._');
}

function decorateFileLikeBlob(blob, fileName, relativePath) {
  Object.defineProperty(blob, 'name', {
    value: fileName,
    enumerable: true,
    configurable: false,
    writable: false,
  });
  if (relativePath !== undefined) {
    Object.defineProperty(blob, 'webkitRelativePath', {
      value: relativePath,
      enumerable: true,
      configurable: false,
      writable: false,
    });
  }
  return blob;
}

function mapFsErrorCode(err) {
  const code = err && typeof err === 'object' && 'code' in err ? err.code : '';
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'INPUT_NOT_FOUND';
  if (code === 'EACCES' || code === 'EPERM') return 'INPUT_ACCESS_DENIED';
  return 'INPUT_READ_FAILED';
}

async function openLazyBlob(filePath, mimeType, inputKind) {
  try {
    return mimeType ? await openAsBlob(filePath, { type: mimeType }) : await openAsBlob(filePath);
  } catch (err) {
    throw new AcceptanceFailure(mapFsErrorCode(err), inputKind);
  }
}

async function openSingleSelectedArchiveInput(rawTargetPath, maxInputFiles) {
  if (typeof rawTargetPath !== 'string' || rawTargetPath.trim().length === 0) {
    throw new AcceptanceFailure('MISSING_INPUT');
  }
  if (rawTargetPath.includes('\0')) {
    throw new AcceptanceFailure('UNSAFE_ARCHIVE_PATH');
  }

  const absPath = resolve(rawTargetPath);
  let st;
  try {
    st = await lstat(absPath);
  } catch (err) {
    throw new AcceptanceFailure(mapFsErrorCode(err));
  }

  if (st.isSymbolicLink()) {
    throw new AcceptanceFailure('UNSAFE_ARCHIVE_ENTRY');
  }

  if (st.isFile()) {
    const rawBase = basename(absPath);
    const isZip = rawBase.toLowerCase().endsWith('.zip');
    const inputKind = isZip ? 'zip' : 'none';
    const blob = await openLazyBlob(absPath, isZip ? 'application/zip' : undefined, inputKind);
    const safeName = isZip
      ? 'archive.zip'
      : SAFE_SINGLE_BASENAME_RE.test(rawBase)
        ? rawBase
        : 'single-input.dat';
    return {
      inputKind,
      files: [decorateFileLikeBlob(blob, safeName)],
    };
  }

  if (st.isDirectory()) {
    const inputKind = 'directory';
    let rootEntries;
    try {
      rootEntries = await readdir(absPath, { withFileTypes: true });
    } catch (err) {
      throw new AcceptanceFailure(mapFsErrorCode(err), inputKind);
    }
    rootEntries.sort((a, b) => compareAscii(a.name, b.name));

    let scannedEntries = rootEntries.length;
    if (scannedEntries > maxInputFiles) {
      throw new AcceptanceFailure('ARCHIVE_LIMIT_EXCEEDED', inputKind);
    }

    const files = [];
    let sawNonIgnoredEntry = false;

    for (const entry of rootEntries) {
      if (isIgnoredFsEntryName(entry.name)) continue;
      sawNonIgnoredEntry = true;

      if (entry.name.toLowerCase().endsWith('.zip')) {
        if (entry.isSymbolicLink()) {
          throw new AcceptanceFailure('UNSAFE_ARCHIVE_ENTRY', inputKind);
        }
        throw new AcceptanceFailure('MIXED_ARCHIVE_INPUT', inputKind);
      }

      if (entry.name === 'data') {
        if (entry.isSymbolicLink()) {
          throw new AcceptanceFailure('UNSAFE_ARCHIVE_ENTRY', inputKind);
        }
        if (entry.isDirectory()) {
          const dataDir = join(absPath, 'data');
          let dataEntries;
          try {
            dataEntries = await readdir(dataDir, { withFileTypes: true });
          } catch (err) {
            throw new AcceptanceFailure(mapFsErrorCode(err), inputKind);
          }
          dataEntries.sort((a, b) => compareAscii(a.name, b.name));
          scannedEntries += dataEntries.length;
          if (scannedEntries > maxInputFiles) {
            throw new AcceptanceFailure('ARCHIVE_LIMIT_EXCEEDED', inputKind);
          }

          for (const sub of dataEntries) {
            if (isIgnoredFsEntryName(sub.name)) continue;
            if (sub.name.toLowerCase().endsWith('.zip')) {
              if (sub.isSymbolicLink()) {
                throw new AcceptanceFailure('UNSAFE_ARCHIVE_ENTRY', inputKind);
              }
              throw new AcceptanceFailure('MIXED_ARCHIVE_INPUT', inputKind);
            }
            if (!SHARD_CANDIDATE_RE.test(sub.name)) continue;
            if (sub.isSymbolicLink() || !sub.isFile()) {
              throw new AcceptanceFailure('UNSAFE_ARCHIVE_ENTRY', inputKind);
            }
            const blob = await openLazyBlob(join(dataDir, sub.name), undefined, inputKind);
            files.push(decorateFileLikeBlob(blob, sub.name, `data/${sub.name}`));
          }
        }
        continue;
      }

      if (SHARD_CANDIDATE_RE.test(entry.name)) {
        if (entry.isSymbolicLink() || !entry.isFile()) {
          throw new AcceptanceFailure('UNSAFE_ARCHIVE_ENTRY', inputKind);
        }
        const blob = await openLazyBlob(join(absPath, entry.name), undefined, inputKind);
        files.push(decorateFileLikeBlob(blob, entry.name, entry.name));
      }
    }

    if (files.length === 0 && sawNonIgnoredEntry) {
      files.push(decorateFileLikeBlob(new Blob([]), 'inert.txt', 'inert.txt'));
    }

    return { inputKind, files };
  }

  throw new AcceptanceFailure('UNSAFE_ARCHIVE_ENTRY');
}

export function parseRecallArchiveCliArgs(argv) {
  if (!Array.isArray(argv)) {
    throw new AcceptanceFailure('INVALID_ARGS');
  }

  const inputs = [];
  let date;
  let monthDay;
  let timeZone;
  let positionalOnly = false;

  const knownFlags = new Set([
    '--input',
    '-i',
    '--date',
    '--local-date',
    '--month-day',
    '--mm-dd',
    '--time-zone',
    '--tz',
  ]);

  const takeValue = (inlineValue, index) => {
    if (inlineValue !== undefined) {
      if (inlineValue.length === 0) throw new AcceptanceFailure('INVALID_ARGS');
      return { value: inlineValue, nextIndex: index };
    }
    const next = argv[index + 1];
    if (typeof next !== 'string' || next.length === 0 || next === '--') {
      throw new AcceptanceFailure('INVALID_ARGS');
    }
    const nextFlagName = next.includes('=') ? next.slice(0, next.indexOf('=')) : next;
    if (knownFlags.has(nextFlagName)) {
      throw new AcceptanceFailure('INVALID_ARGS');
    }
    return { value: next, nextIndex: index + 1 };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== 'string' || arg.length === 0) {
      throw new AcceptanceFailure('INVALID_ARGS');
    }

    if (positionalOnly) {
      inputs.push(arg);
      continue;
    }

    if (arg === '--') {
      positionalOnly = true;
      continue;
    }

    if (arg.startsWith('-')) {
      const eqIdx = arg.indexOf('=');
      const flag = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
      const inlineValue = eqIdx === -1 ? undefined : arg.slice(eqIdx + 1);

      if (flag === '--input' || flag === '-i') {
        const parsed = takeValue(inlineValue, i);
        inputs.push(parsed.value);
        i = parsed.nextIndex;
        continue;
      }

      if (flag === '--date' || flag === '--local-date') {
        if (date !== undefined) throw new AcceptanceFailure('INVALID_ARGS');
        const parsed = takeValue(inlineValue, i);
        date = parsed.value;
        i = parsed.nextIndex;
        continue;
      }

      if (flag === '--month-day' || flag === '--mm-dd') {
        if (monthDay !== undefined) throw new AcceptanceFailure('INVALID_ARGS');
        const parsed = takeValue(inlineValue, i);
        monthDay = parsed.value;
        i = parsed.nextIndex;
        continue;
      }

      if (flag === '--time-zone' || flag === '--tz') {
        if (timeZone !== undefined) throw new AcceptanceFailure('INVALID_ARGS');
        const parsed = takeValue(inlineValue, i);
        timeZone = parsed.value;
        i = parsed.nextIndex;
        continue;
      }

      throw new AcceptanceFailure('INVALID_ARGS');
    }

    inputs.push(arg);
  }

  if (inputs.length === 0) {
    throw new AcceptanceFailure('MISSING_INPUT');
  }
  if (inputs.length > 1) {
    throw new AcceptanceFailure('MULTIPLE_INPUTS');
  }

  return {
    inputPath: inputs[0],
    ...(date !== undefined ? { date } : {}),
    ...(monthDay !== undefined ? { monthDay } : {}),
    ...(timeZone !== undefined ? { timeZone } : {}),
  };
}

function resolveDateStrategy(runtime, rawTimeZone, inputKind) {
  const candidateTz =
    rawTimeZone !== undefined
      ? rawTimeZone
      : Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  if (typeof candidateTz !== 'string' || candidateTz.trim().length === 0) {
    throw new AcceptanceFailure('INVALID_TIME_ZONE', inputKind);
  }
  const tz = candidateTz.trim();
  const upper = tz.toUpperCase();

  if (upper === 'UTC' || upper === 'GMT' || tz === 'Z') {
    return {
      normalizedTimeZone: 'UTC',
      dateNormalizer: { kind: 'utc_offset', utcOffsetMinutes: 0 },
      formatAtMs: ms => runtime.formatCivilDateAtUtcOffset(ms, 0),
    };
  }

  const fixedMatch = FIXED_OFFSET_TZ_RE.exec(tz);
  if (fixedMatch) {
    const sign = fixedMatch[1] === '-' ? -1 : 1;
    const hours = Number(fixedMatch[2]);
    const minutes = fixedMatch[3] ? Number(fixedMatch[3]) : 0;
    if (hours > 14 || minutes > 59 || (hours === 14 && minutes > 0)) {
      throw new AcceptanceFailure('INVALID_TIME_ZONE', inputKind);
    }
    const utcOffsetMinutes = sign * (hours * 60 + minutes);
    const paddedHours = String(hours).padStart(2, '0');
    const paddedMinutes = String(minutes).padStart(2, '0');
    return {
      normalizedTimeZone: `${sign < 0 ? '-' : '+'}${paddedHours}:${paddedMinutes}`,
      dateNormalizer: { kind: 'utc_offset', utcOffsetMinutes },
      formatAtMs: ms => runtime.formatCivilDateAtUtcOffset(ms, utcOffsetMinutes),
    };
  }

  try {
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(0);
  } catch {
    throw new AcceptanceFailure('INVALID_TIME_ZONE', inputKind);
  }

  return {
    normalizedTimeZone: tz,
    dateNormalizer: { kind: 'iana_time_zone', timeZone: tz },
    formatAtMs: ms => runtime.resolveRecallLocalDate(ms, tz),
  };
}

function resolveTargetLocalDate(runtime, dateStrategy, options, inputKind) {
  const nowMs =
    options.nowMs !== undefined ? options.nowMs : Date.now();
  if (typeof nowMs !== 'number' || !Number.isSafeInteger(nowMs)) {
    throw new AcceptanceFailure('INVALID_LOCAL_DATE', inputKind);
  }

  const clockIso = dateStrategy.formatAtMs(nowMs);
  const clockParsed = runtime.parseGregorianDate(clockIso);
  if (!clockParsed) {
    throw new AcceptanceFailure('INVALID_LOCAL_DATE', inputKind);
  }

  const hasDate = options.date !== undefined;
  const hasMonthDay = options.monthDay !== undefined;

  if (hasDate) {
    const parsedDate = runtime.parseGregorianDate(options.date);
    if (!parsedDate) {
      throw new AcceptanceFailure('INVALID_LOCAL_DATE', inputKind);
    }
    if (hasMonthDay) {
      if (!runtime.isValidMonthDay(options.monthDay)) {
        throw new AcceptanceFailure('INVALID_MONTH_DAY', inputKind);
      }
      if (parsedDate.monthDay !== options.monthDay) {
        throw new AcceptanceFailure('CONFLICTING_DATE_ARGS', inputKind);
      }
    }
    return parsedDate;
  }

  if (hasMonthDay) {
    if (!runtime.isValidMonthDay(options.monthDay)) {
      throw new AcceptanceFailure('INVALID_MONTH_DAY', inputKind);
    }
    let anchorYear = clockParsed.year;
    if (options.monthDay === '02-29') {
      while (!runtime.isGregorianLeapYear(anchorYear) && anchorYear < 9996) {
        anchorYear += 1;
      }
    }
    const synthesized = runtime.parseGregorianDate(
      `${String(anchorYear).padStart(4, '0')}-${options.monthDay}`,
    );
    if (!synthesized) {
      throw new AcceptanceFailure('INVALID_MONTH_DAY', inputKind);
    }
    return synthesized;
  }

  return clockParsed;
}

function findEpochMsForLocalDate(dateStrategy, targetDate) {
  const baseNoonUtc = Date.UTC(targetDate.year, targetDate.month - 1, targetDate.day, 12, 0, 0);
  if (!Number.isSafeInteger(baseNoonUtc)) return null;
  for (let deltaHours = -16; deltaHours <= 16; deltaHours += 2) {
    const candidateMs = baseNoonUtc + deltaHours * 3_600_000;
    if (
      Number.isSafeInteger(candidateMs) &&
      dateStrategy.formatAtMs(candidateMs) === targetDate.isoDate
    ) {
      return candidateMs;
    }
  }
  return null;
}

function recordsEquivalentOnReimport(before, after) {
  if (
    before.partitionId !== after.partitionId ||
    before.postId !== after.postId ||
    before.authorAccountId !== after.authorAccountId ||
    before.publishedDate !== after.publishedDate ||
    before.publishedMonth !== after.publishedMonth ||
    before.publishedAtMs !== after.publishedAtMs ||
    before.text !== after.text ||
    before.isExcerpt !== after.isExcerpt ||
    before.source !== after.source ||
    before.postKind !== after.postKind ||
    before.externalLinks.length !== after.externalLinks.length
  ) {
    return false;
  }
  for (let i = 0; i < before.externalLinks.length; i += 1) {
    const left = before.externalLinks[i];
    const right = after.externalLinks[i];
    if (!left || !right || left.url !== right.url || left.label !== right.label) {
      return false;
    }
  }
  return true;
}

export async function runRecallArchiveAcceptance(options) {
  let detectedInputKind = 'none';
  try {
    if (!options || typeof options !== 'object') {
      throw new AcceptanceFailure('INVALID_ARGS');
    }

    const runtime = await loadRecallArchiveRuntime();
    const maxInputFiles =
      options.limits?.maxInputFiles ?? runtime.DEFAULT_MAX_ARCHIVE_INPUT_FILES;

    const opened = await openSingleSelectedArchiveInput(options.inputPath, maxInputFiles);
    detectedInputKind = opened.inputKind;

    const dateStrategy = resolveDateStrategy(runtime, options.timeZone, detectedInputKind);
    const targetDate = resolveTargetLocalDate(runtime, dateStrategy, options, detectedInputKind);

    let archiveRead;
    try {
      archiveRead = await runtime.readRecallArchive(opened.files, options.limits);
    } catch (err) {
      if (err instanceof runtime.RecallArchiveError) {
        throw new AcceptanceFailure(err.code, detectedInputKind);
      }
      throw new AcceptanceFailure('INTERNAL_ERROR', detectedInputKind);
    }

    const parsed = runtime.parseOfficialXArchive({
      partitionId: ACCEPTANCE_PARTITION_ID,
      ownerAccountId: archiveRead.ownerAccountId,
      files: archiveRead.files,
      dateNormalizer: dateStrategy.dateNormalizer,
    });
    if (!parsed.ok) {
      throw new AcceptanceFailure(parsed.code, detectedInputKind);
    }

    const { stats } = parsed;
    const reasonSum =
      stats.rejectedByReason.malformed_entry +
      stats.rejectedByReason.foreign_author +
      stats.rejectedByReason.invalid_date +
      stats.rejectedByReason.pure_repost +
      stats.rejectedByReason.reply_to_other +
      stats.rejectedByReason.unconfirmed_reply;

    if (
      reasonSum !== stats.rejectedTotal ||
      stats.rawTweetCount !== stats.acceptedCount + stats.deduplicatedCount + stats.rejectedTotal ||
      parsed.posts.length !== stats.acceptedCount
    ) {
      throw new AcceptanceFailure('INVARIANT_MISMATCH', detectedInputKind);
    }

    const expectedBatchCount =
      stats.acceptedCount === 0
        ? 0
        : Math.ceil(stats.acceptedCount / runtime.MAX_ARCHIVE_IMPORT_BATCH_SIZE);
    if (parsed.batches.length !== expectedBatchCount) {
      throw new AcceptanceFailure('INVARIANT_MISMATCH', detectedInputKind);
    }

    let flattenedIndex = 0;
    for (const batch of parsed.batches) {
      if (batch.length < 1 || batch.length > runtime.MAX_ARCHIVE_IMPORT_BATCH_SIZE) {
        throw new AcceptanceFailure('INVARIANT_MISMATCH', detectedInputKind);
      }
      for (const item of batch) {
        if (parsed.posts[flattenedIndex]?.postId !== item.postId) {
          throw new AcceptanceFailure('INVARIANT_MISMATCH', detectedInputKind);
        }
        flattenedIndex += 1;
      }
    }
    if (flattenedIndex !== parsed.posts.length) {
      throw new AcceptanceFailure('INVARIANT_MISMATCH', detectedInputKind);
    }

    let selfOriginalPosts = 0;
    let selfThreadPosts = 0;
    let selfQuotePosts = 0;
    const seenAcceptedIds = new Set();

    for (let i = 0; i < parsed.posts.length; i += 1) {
      const post = parsed.posts[i];
      if (!post || seenAcceptedIds.has(post.postId)) {
        throw new AcceptanceFailure('INVARIANT_MISMATCH', detectedInputKind);
      }
      seenAcceptedIds.add(post.postId);

      if (
        post.authorAccountId !== archiveRead.ownerAccountId ||
        post.isSelfAuthor !== true ||
        post.source !== 'official_archive' ||
        !runtime.parseGregorianDate(post.publishedDate)
      ) {
        throw new AcceptanceFailure('INVARIANT_MISMATCH', detectedInputKind);
      }

      if (post.postKind === 'self_original') selfOriginalPosts += 1;
      else if (post.postKind === 'self_thread') selfThreadPosts += 1;
      else if (post.postKind === 'self_quote') selfQuotePosts += 1;
      else throw new AcceptanceFailure('INVARIANT_MISMATCH', detectedInputKind);

      if (i > 0) {
        const prev = parsed.posts[i - 1];
        const chronologicalOrderOk =
          prev.publishedAtMs < post.publishedAtMs ||
          (prev.publishedAtMs === post.publishedAtMs && prev.postId < post.postId);
        if (!chronologicalOrderOk) {
          throw new AcceptanceFailure('INVARIANT_MISMATCH', detectedInputKind);
        }
      }
    }

    // Re-import deduplication & zero-downgrade check across full archive batches in memory.
    const parsedReplay = runtime.parseOfficialXArchive({
      partitionId: ACCEPTANCE_PARTITION_ID,
      ownerAccountId: archiveRead.ownerAccountId,
      files: archiveRead.files,
      dateNormalizer: dateStrategy.dateNormalizer,
    });
    if (!parsedReplay.ok || parsedReplay.posts.length !== parsed.posts.length) {
      throw new AcceptanceFailure('REIMPORT_DRIFT', detectedInputKind);
    }

    const storedById = new Map();
    for (const batch of parsed.batches) {
      for (const post of batch) {
        storedById.set(post.postId, runtime.mergeRecallRecord(storedById.get(post.postId), post));
      }
    }
    const sizeBeforeReimport = storedById.size;
    if (sizeBeforeReimport !== parsed.posts.length) {
      throw new AcceptanceFailure('INVARIANT_MISMATCH', detectedInputKind);
    }

    let reimportMutated = 0;
    for (const batch of parsedReplay.batches) {
      for (const incoming of batch) {
        const before = storedById.get(incoming.postId);
        const merged = runtime.mergeRecallRecord(before, incoming);
        if (!before || !recordsEquivalentOnReimport(before, merged)) {
          reimportMutated += 1;
        }
        storedById.set(incoming.postId, merged);
      }
    }

    const mergedCandidates = runtime.mergeRecallTimelineBatch(parsed.posts, parsedReplay.posts, {
      ownerAccountId: archiveRead.ownerAccountId,
    });
    const reimportAdded = Math.max(
      0,
      storedById.size - sizeBeforeReimport,
      mergedCandidates.length - parsed.posts.length,
    );
    if (
      reimportAdded !== 0 ||
      reimportMutated !== 0 ||
      storedById.size !== sizeBeforeReimport ||
      mergedCandidates.length !== parsed.posts.length
    ) {
      throw new AcceptanceFailure('REIMPORT_DRIFT', detectedInputKind);
    }

    // On-This-Day recall evaluation, cursor pagination, ordering, and count verification.
    const activeQuery = {
      partitionId: ACCEPTANCE_PARTITION_ID,
      localDate: targetDate.isoDate,
      querySeq: 1,
      selectedYear: null,
      authorityEpoch: 1,
      recallRev: 1,
    };

    const firstPage = runtime.evaluateOnThisDayRecall({
      partitionId: ACCEPTANCE_PARTITION_ID,
      localDate: targetDate.isoDate,
      ownerAccountId: archiveRead.ownerAccountId,
      authorityEpoch: 1,
      recallRev: 1,
      querySeq: 1,
      posts: parsed.posts,
      limit: runtime.DEFAULT_RECALL_PAGE_LIMIT,
    });
    if (!firstPage.ok) {
      throw new AcceptanceFailure(firstPage.code, detectedInputKind);
    }

    const loadedRecallIds = new Set(firstPage.items.map(item => item.postId));
    if (loadedRecallIds.size !== firstPage.items.length) {
      throw new AcceptanceFailure('INVARIANT_MISMATCH', detectedInputKind);
    }
    const pagedRecallItems = [...firstPage.items];
    let recallPages = 1;
    let currentPage = firstPage;
    const maxAllowedPages =
      Math.ceil(Math.max(1, parsed.posts.length) / runtime.DEFAULT_RECALL_PAGE_LIMIT) + 1;

    while (currentPage.hasMore) {
      if (!currentPage.nextCursor || recallPages >= maxAllowedPages) {
        throw new AcceptanceFailure('INVARIANT_MISMATCH', detectedInputKind);
      }
      const nextPage = runtime.evaluateOnThisDayRecall({
        partitionId: ACCEPTANCE_PARTITION_ID,
        localDate: targetDate.isoDate,
        ownerAccountId: archiveRead.ownerAccountId,
        authorityEpoch: 1,
        recallRev: 1,
        querySeq: 1,
        posts: parsed.posts,
        limit: runtime.DEFAULT_RECALL_PAGE_LIMIT,
        cursor: currentPage.nextCursor,
      });
      if (!nextPage.ok) {
        throw new AcceptanceFailure(nextPage.code, detectedInputKind);
      }
      if (
        nextPage.items.length < 1 ||
        nextPage.items.length > runtime.DEFAULT_RECALL_PAGE_LIMIT ||
        !runtime.canAppendRecallPage(activeQuery, nextPage, loadedRecallIds)
      ) {
        throw new AcceptanceFailure('INVARIANT_MISMATCH', detectedInputKind);
      }
      for (const item of nextPage.items) {
        loadedRecallIds.add(item.postId);
        pagedRecallItems.push(item);
      }
      recallPages += 1;
      currentPage = nextPage;
    }

    if (currentPage.nextCursor !== null) {
      throw new AcceptanceFailure('INVARIANT_MISMATCH', detectedInputKind);
    }

    let directMatchCount = 0;
    for (const post of parsed.posts) {
      const postDate = runtime.parseGregorianDate(post.publishedDate);
      if (postDate && postDate.year < targetDate.year && postDate.monthDay === targetDate.monthDay) {
        directMatchCount += 1;
      }
    }

    let yearsCountSum = 0;
    for (let i = 0; i < firstPage.years.length; i += 1) {
      const y = firstPage.years[i];
      if (!y || y.year >= targetDate.year || y.postCount < 1) {
        throw new AcceptanceFailure('INVARIANT_MISMATCH', detectedInputKind);
      }
      if (i > 0 && firstPage.years[i - 1].year <= y.year) {
        throw new AcceptanceFailure('INVARIANT_MISMATCH', detectedInputKind);
      }
      yearsCountSum += y.postCount;
    }

    if (
      firstPage.postCount !== directMatchCount ||
      firstPage.filteredPostCount !== firstPage.postCount ||
      pagedRecallItems.length !== firstPage.postCount ||
      firstPage.years.length !== firstPage.yearCount ||
      yearsCountSum !== firstPage.postCount
    ) {
      throw new AcceptanceFailure('INVARIANT_MISMATCH', detectedInputKind);
    }

    const countedByYear = new Map();
    for (let i = 0; i < pagedRecallItems.length; i += 1) {
      const item = pagedRecallItems[i];
      if (!item || item.monthDay !== targetDate.monthDay || item.year >= targetDate.year) {
        throw new AcceptanceFailure('INVARIANT_MISMATCH', detectedInputKind);
      }
      countedByYear.set(item.year, (countedByYear.get(item.year) ?? 0) + 1);
      if (i > 0 && runtime.compareRecallItems(pagedRecallItems[i - 1], item) >= 0) {
        throw new AcceptanceFailure('INVARIANT_MISMATCH', detectedInputKind);
      }
    }

    if (countedByYear.size !== firstPage.years.length) {
      throw new AcceptanceFailure('INVARIANT_MISMATCH', detectedInputKind);
    }
    for (const summary of firstPage.years) {
      if (countedByYear.get(summary.year) !== summary.postCount) {
        throw new AcceptanceFailure('INVARIANT_MISMATCH', detectedInputKind);
      }
    }

    const replayRecall = runtime.evaluateOnThisDayRecall({
      partitionId: ACCEPTANCE_PARTITION_ID,
      localDate: targetDate.isoDate,
      ownerAccountId: archiveRead.ownerAccountId,
      authorityEpoch: 1,
      recallRev: 1,
      querySeq: 2,
      posts: mergedCandidates,
      limit: runtime.DEFAULT_RECALL_PAGE_LIMIT,
    });
    if (
      !replayRecall.ok ||
      replayRecall.postCount !== firstPage.postCount ||
      replayRecall.yearCount !== firstPage.yearCount
    ) {
      throw new AcceptanceFailure('REIMPORT_DRIFT', detectedInputKind);
    }

    const syntheticNowMs = findEpochMsForLocalDate(dateStrategy, targetDate);
    if (syntheticNowMs !== null) {
      const recallState = {
        ...runtime.createDefaultRecallState(archiveRead.ownerAccountId),
        timelineEnabled: true,
        enabled: true,
        recallRev: 1,
      };
      const serviceCheck = runtime.runRecallCommand({
        request: {
          op: 'summary',
          partitionId: ACCEPTANCE_PARTITION_ID,
          authorityEpoch: 1,
          querySeq: 1,
        },
        ledger: {
          partitionId: ACCEPTANCE_PARTITION_ID,
          displayHandle: 'self',
          displayName: 'Self',
          stableAccountId: archiveRead.ownerAccountId,
          mode: 'EXT_IDB',
          authorityEpoch: 1,
          activeMigrationId: null,
          migrationPhase: 'IDLE',
          footprintState: 'off',
          dailyDigestEnabled: false,
          clearEpoch: 0,
          footprintMutationRev: 0,
          recall: recallState,
          updatedAtMs: 0,
        },
        posts: [...storedById.values()],
        context: {
          actorId: 'acceptance',
          authRev: 1,
          canManage: false,
          canImport: false,
          canNotify: false,
          permissionGranted: false,
          nowMs: syntheticNowMs,
          timeZone: dateStrategy.normalizedTimeZone,
        },
      });
      if (
        !serviceCheck.reply.ok ||
        serviceCheck.reply.totalCount !== firstPage.postCount ||
        serviceCheck.reply.yearCount !== firstPage.yearCount
      ) {
        throw new AcceptanceFailure('INVARIANT_MISMATCH', detectedInputKind);
      }
    }

    return sanitizeRecallArchiveReport({
      status: 'PASS',
      code: 'OK',
      inputKind: detectedInputKind,
      counts: {
        shardFiles: archiveRead.files.length,
        rawTweets: stats.rawTweetCount,
        acceptedPosts: stats.acceptedCount,
        selfOriginalPosts,
        selfThreadPosts,
        selfQuotePosts,
        deduplicatedTweets: stats.deduplicatedCount,
        rejectedTweets: stats.rejectedTotal,
        rejectedMalformed: stats.rejectedByReason.malformed_entry,
        rejectedForeignAuthor: stats.rejectedByReason.foreign_author,
        rejectedInvalidDate: stats.rejectedByReason.invalid_date,
        rejectedPureRepost: stats.rejectedByReason.pure_repost,
        rejectedReplyToOther: stats.rejectedByReason.reply_to_other,
        rejectedUnconfirmedReply: stats.rejectedByReason.unconfirmed_reply,
        batchCount: parsed.batches.length,
        reimportAdded,
        reimportMutated,
        recallYears: firstPage.yearCount,
        recallPosts: firstPage.postCount,
        recallPages,
      },
    });
  } catch (err) {
    if (err instanceof AcceptanceFailure) {
      return sanitizeRecallArchiveReport({
        status: 'FAIL',
        code: err.code,
        inputKind: err.inputKind,
      });
    }
    return sanitizeRecallArchiveReport({
      status: 'FAIL',
      code: 'INTERNAL_ERROR',
      inputKind: detectedInputKind,
    });
  }
}

export async function runRecallArchiveCli(argv) {
  try {
    const cliOptions = parseRecallArchiveCliArgs(argv);
    return await runRecallArchiveAcceptance(cliOptions);
  } catch (err) {
    if (err instanceof AcceptanceFailure) {
      return sanitizeRecallArchiveReport({
        status: 'FAIL',
        code: err.code,
        inputKind: err.inputKind,
      });
    }
    return sanitizeRecallArchiveReport({
      status: 'FAIL',
      code: 'INTERNAL_ERROR',
      inputKind: 'none',
    });
  }
}

function isDirectCliInvocation() {
  const entry = process.argv[1];
  if (typeof entry !== 'string' || entry.length === 0) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(entry));
  } catch {
    try {
      return import.meta.url === pathToFileURL(resolve(entry)).href;
    } catch {
      return false;
    }
  }
}

if (isDirectCliInvocation()) {
  Object.defineProperty(globalThis, 'fetch', {
    value: () => {
      throw new Error('NETWORK_FORBIDDEN');
    },
    configurable: true,
    writable: false,
  });

  let finalized = false;
  const finish = report => {
    if (finalized) return;
    finalized = true;
    const safeReport = sanitizeRecallArchiveReport(report);
    process.stdout.write(`${JSON.stringify(safeReport)}\n`);
    process.exitCode = safeReport.status === 'PASS' ? 0 : 1;
  };

  process.on('uncaughtException', () => {
    finish({ status: 'FAIL', code: 'INTERNAL_ERROR', inputKind: 'none' });
  });
  process.on('unhandledRejection', () => {
    finish({ status: 'FAIL', code: 'INTERNAL_ERROR', inputKind: 'none' });
  });

  const report = await runRecallArchiveCli(process.argv.slice(2));
  finish(report);
}
