import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ALLOWED_RECALL_ARCHIVE_CODES,
  RECALL_ARCHIVE_COUNT_KEYS,
  formatRecallArchiveReport,
  runRecallArchiveAcceptance,
  runRecallArchiveCli,
  sanitizeRecallArchiveReport,
  type RecallArchiveAcceptanceReport,
} from '../../scripts/acceptance/recall-archive.mjs';

const CLI_SCRIPT_PATH = fileURLToPath(
  new URL('../../scripts/acceptance/recall-archive.mjs', import.meta.url),
);

const SENTINEL_ACCOUNT_ID = '1874000000000000042';
const SENTINEL_FOREIGN_ID = '1874000000000000777';
const SENTINEL_HANDLE = 'mori_sentinel';
const SENTINEL_DISPLAY_NAME = 'Mori Private Sentinel';
const SENTINEL_BODY = 'SENTINEL_ORIGINAL_BODY_9941';
const SENTINEL_URL = 'https://sentinel.example/private-note-8821';
const SENTINEL_DM = 'SENTINEL_DIRECT_MESSAGE_SECRET_7732';
const SENTINEL_PATH_SEGMENT = 'xh_sentinel_dir_5519';

const encoder = new TextEncoder();

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let bit = 0; bit < 8; bit += 1) {
      c = (c & 1) !== 0 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function computeCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

interface ZipEntryInput {
  readonly name: string;
  readonly content: string | Uint8Array;
  readonly method?: 0 | 8;
  readonly corruptPayloadByte?: boolean;
}

function buildSyntheticZipBytes(entries: readonly ZipEntryInput[]): Uint8Array {
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const rawBytes =
      typeof entry.content === 'string' ? encoder.encode(entry.content) : entry.content;
    const method = entry.method ?? 8;
    const compressed =
      method === 8 ? new Uint8Array(deflateRawSync(rawBytes)) : new Uint8Array(rawBytes);
    if (entry.corruptPayloadByte && compressed.byteLength > 0) {
      compressed[0] = (compressed[0]! ^ 0xff) & 0xff;
    }
    const crc = computeCrc32(rawBytes);

    const lfh = new Uint8Array(30 + nameBytes.byteLength);
    const lfhView = new DataView(lfh.buffer);
    lfhView.setUint32(0, 0x04034b50, true);
    lfhView.setUint16(4, 20, true);
    lfhView.setUint16(6, 0x0800, true);
    lfhView.setUint16(8, method, true);
    lfhView.setUint32(14, crc, true);
    lfhView.setUint32(18, compressed.byteLength, true);
    lfhView.setUint32(22, rawBytes.byteLength, true);
    lfhView.setUint16(26, nameBytes.byteLength, true);
    lfh.set(nameBytes, 30);

    const localHeaderOffset = offset;
    localParts.push(lfh, compressed);
    offset += lfh.byteLength + compressed.byteLength;

    const cdh = new Uint8Array(46 + nameBytes.byteLength);
    const cdhView = new DataView(cdh.buffer);
    cdhView.setUint32(0, 0x02014b50, true);
    cdhView.setUint16(4, (3 << 8) | 20, true);
    cdhView.setUint16(6, 20, true);
    cdhView.setUint16(8, 0x0800, true);
    cdhView.setUint16(10, method, true);
    cdhView.setUint32(16, crc, true);
    cdhView.setUint32(20, compressed.byteLength, true);
    cdhView.setUint32(24, rawBytes.byteLength, true);
    cdhView.setUint16(28, nameBytes.byteLength, true);
    cdhView.setUint32(38, (0o100644 << 16) >>> 0, true);
    cdhView.setUint32(42, localHeaderOffset, true);
    cdh.set(nameBytes, 46);
    centralParts.push(cdh);
  }

  const cdBytes = concatBytes(centralParts);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, entries.length, true);
  eocdView.setUint16(10, entries.length, true);
  eocdView.setUint32(12, cdBytes.byteLength, true);
  eocdView.setUint32(16, offset, true);

  return concatBytes([...localParts, cdBytes, eocd]);
}

function makeAccountShard(
  accountId = SENTINEL_ACCOUNT_ID,
  username = SENTINEL_HANDLE,
  accountDisplayName = SENTINEL_DISPLAY_NAME,
): string {
  return `window.YTD.account.part0 = ${JSON.stringify([
    {
      account: {
        accountId,
        username,
        accountDisplayName,
      },
    },
  ])};`;
}

function makeTweetsShard(
  partIndex: number,
  tweets: readonly unknown[],
  namespace: 'tweets' | 'tweet' = 'tweets',
): string {
  return `window.YTD.${namespace}.part${partIndex} = ${JSON.stringify(tweets)};`;
}

function buildStandardSyntheticShards(): {
  readonly accountJs: string;
  readonly tweetsPart0Js: string;
  readonly tweetsPart1Js: string;
} {
  const part0Tweets: unknown[] = [
    // 1. 2025-12-31 morning self_original (higher ID, earlier timestamp)
    {
      tweet: {
        id_str: '2025123199',
        created_at: 'Wed Dec 31 09:00:00 +0000 2025',
        full_text: `${SENTINEL_BODY} morning note`,
        retweeted: false,
        entities: {
          user_mentions: [],
          urls: [
            {
              url: 'https://t.co/abc',
              expanded_url: SENTINEL_URL,
              display_url: 'sentinel.example/private-note',
            },
          ],
        },
      },
    },
    // 2. 2025-12-31 evening self_quote (lower ID, later timestamp)
    {
      tweet: {
        id_str: '2025123108',
        created_at: 'Wed Dec 31 18:30:00 +0000 2025',
        full_text: `${SENTINEL_BODY} quote reflection`,
        retweeted: false,
        is_quote_status: true,
        quoted_status_id_str: '1900000001',
        entities: { user_mentions: [], urls: [] },
      },
    },
    // 3. 2023-12-31 technical "RT @60fps: ..." self_original (not a repost)
    {
      tweet: {
        id_str: '2023123101',
        created_at: 'Sun Dec 31 11:15:00 +0000 2023',
        full_text: `RT @60fps: ${SENTINEL_BODY} frame pacing budget`,
        retweeted: false,
        entities: { user_mentions: [], urls: [] },
      },
    },
    // 4. 2021-12-31 self_thread root
    {
      tweet: {
        id_str: '2021123101',
        created_at: 'Fri Dec 31 08:00:00 +0000 2021',
        full_text: `${SENTINEL_BODY} thread root`,
        retweeted: false,
        entities: { user_mentions: [], urls: [] },
      },
    },
    // 5. Rejected: pure_repost
    {
      tweet: {
        id_str: '3000000001',
        created_at: 'Wed Dec 31 10:00:00 +0000 2025',
        full_text: `RT @alice: ${SENTINEL_BODY} repost`,
        retweeted: true,
      },
    },
    // 6. Rejected: reply_to_other
    {
      tweet: {
        id_str: '3000000002',
        created_at: 'Wed Dec 31 10:05:00 +0000 2025',
        full_text: `@alice ${SENTINEL_BODY} reply to other`,
        in_reply_to_status_id_str: '2999999999',
        in_reply_to_user_id_str: SENTINEL_FOREIGN_ID,
      },
    },
    // 7. Rejected: unconfirmed_reply (missing parent in archive)
    {
      tweet: {
        id_str: '3000000003',
        created_at: 'Wed Dec 31 10:10:00 +0000 2025',
        full_text: `${SENTINEL_BODY} orphan self reply`,
        in_reply_to_status_id_str: '2888888888',
        in_reply_to_user_id_str: SENTINEL_ACCOUNT_ID,
      },
    },
  ];

  const part1Tweets: unknown[] = [
    // 8. Cross-shard duplicate of 2025123199 -> deduplicated
    {
      tweet: {
        id_str: '2025123199',
        created_at: 'Wed Dec 31 09:00:00 +0000 2025',
        full_text: `${SENTINEL_BODY} morning note`,
        retweeted: false,
        entities: { user_mentions: [], urls: [] },
      },
    },
    // 9. 2021-12-31 confirmed self_thread child replying to part0 root
    {
      tweet: {
        id_str: '2021123102',
        created_at: 'Fri Dec 31 08:05:00 +0000 2021',
        full_text: `${SENTINEL_BODY} thread continuation`,
        retweeted: false,
        in_reply_to_status_id_str: '2021123101',
        in_reply_to_user_id_str: SENTINEL_ACCOUNT_ID,
        entities: { user_mentions: [], urls: [] },
      },
    },
    // 10. 2024-02-29 leap-day self_original
    {
      tweet: {
        id_str: '2024022901',
        created_at: 'Thu Feb 29 12:00:00 +0000 2024',
        full_text: `${SENTINEL_BODY} leap year note`,
        retweeted: false,
        entities: { user_mentions: [], urls: [] },
      },
    },
    // 11. 2026-12-31 current-day post (accepted into timeline, excluded from 2026-12-31 recall)
    {
      tweet: {
        id_str: '2026123101',
        created_at: 'Thu Dec 31 15:00:00 +0000 2026',
        full_text: `${SENTINEL_BODY} today post`,
        retweeted: false,
        entities: { user_mentions: [], urls: [] },
      },
    },
    // 12. Rejected: foreign_author
    {
      tweet: {
        id_str: '3000000004',
        created_at: 'Wed Dec 31 12:00:00 +0000 2025',
        full_text: `${SENTINEL_BODY} foreign author entry`,
        user_id_str: SENTINEL_FOREIGN_ID,
      },
    },
    // 13. Rejected: invalid_date
    {
      tweet: {
        id_str: '3000000005',
        created_at: 'InvalidDate 99 2025',
        full_text: `${SENTINEL_BODY} invalid timestamp`,
      },
    },
    // 14. Rejected: malformed_entry (missing id)
    {
      tweet: {
        created_at: 'Wed Dec 31 12:00:00 +0000 2025',
        full_text: `${SENTINEL_BODY} missing post id`,
      },
    },
  ];

  return {
    accountJs: makeAccountShard(),
    tweetsPart0Js: makeTweetsShard(0, part0Tweets),
    tweetsPart1Js: makeTweetsShard(1, part1Tweets),
  };
}

const tempRoots: string[] = [];

async function makeIsolatedDir(): Promise<string> {
  const base = await mkdtemp(join(tmpdir(), 'xh-recall-acc-'));
  tempRoots.push(base);
  const nested = join(base, SENTINEL_PATH_SEGMENT);
  await mkdir(nested, { recursive: true });
  return nested;
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function assertStrictWhitelistAndZeroLeakage(
  rawStdout: string,
  rawStderr: string,
  extraSentinels: readonly string[] = [],
): RecallArchiveAcceptanceReport {
  expect(rawStderr).toBe('');
  const lines = rawStdout.trim().split('\n');
  expect(lines).toHaveLength(1);
  const line = lines[0]!;

  const forbiddenTokens = [
    SENTINEL_ACCOUNT_ID,
    SENTINEL_FOREIGN_ID,
    SENTINEL_HANDLE,
    SENTINEL_DISPLAY_NAME,
    SENTINEL_BODY,
    SENTINEL_URL,
    SENTINEL_DM,
    SENTINEL_PATH_SEGMENT,
    '2025123199',
    '2025123108',
    '2023123101',
    '2021123101',
    '2024022901',
    '2026-12-31',
    '2025-12-31',
    '2024-02-29',
    '12-31',
    '02-29',
    'Asia/Shanghai',
    'Error:',
    'at ',
    ...extraSentinels,
  ];
  for (const token of forbiddenTokens) {
    expect(rawStdout).not.toContain(token);
  }
  expect(line).not.toContain('/');
  expect(line).not.toContain('\\');

  const parsed: unknown = JSON.parse(line);
  expect(typeof parsed).toBe('object');
  expect(parsed).not.toBeNull();
  const obj = parsed as Record<string, unknown>;
  expect(Object.keys(obj).sort()).toEqual(['code', 'counts', 'inputKind', 'status']);
  expect(['PASS', 'FAIL']).toContain(obj.status);
  expect(typeof obj.code).toBe('string');
  expect(ALLOWED_RECALL_ARCHIVE_CODES.has(obj.code as string)).toBe(true);
  expect(['zip', 'directory', 'none']).toContain(obj.inputKind);

  const counts = obj.counts as Record<string, unknown>;
  expect(Object.keys(counts)).toEqual([...RECALL_ARCHIVE_COUNT_KEYS]);
  for (const key of RECALL_ARCHIVE_COUNT_KEYS) {
    const val = counts[key];
    expect(typeof val).toBe('number');
    expect(Number.isSafeInteger(val)).toBe(true);
    expect((val as number) >= 0).toBe(true);
  }

  return parsed as RecallArchiveAcceptanceReport;
}

function runCliSubprocess(
  args: readonly string[],
  isolatedHomeDir: string,
): { readonly exitCode: number | null; readonly stdout: string; readonly stderr: string } {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: isolatedHomeDir,
    USERPROFILE: isolatedHomeDir,
    XDG_CONFIG_HOME: join(isolatedHomeDir, '.config'),
    TZ: 'UTC',
  };
  const proc = spawnSync(process.execPath, [CLI_SCRIPT_PATH, ...args], {
    cwd: isolatedHomeDir,
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return {
    exitCode: proc.status,
    stdout: proc.stdout ?? '',
    stderr: proc.stderr ?? '',
  };
}

describe('F05 read-only official archive acceptance CLI', () => {
  it('verifies multi-shard official ZIP in memory without temp extraction or sentinel leakage', async () => {
    const workDir = await makeIsolatedDir();
    const shards = buildStandardSyntheticShards();
    const zipPath = join(workDir, 'official-synthetic.zip');
    await writeFile(
      zipPath,
      buildSyntheticZipBytes([
        { name: 'Your archive.html', content: `<html>${SENTINEL_DM}</html>` },
        { name: 'data/account.js', content: shards.accountJs },
        { name: 'data/tweets.js', content: shards.tweetsPart0Js },
        { name: 'data/tweets-part1.js', content: shards.tweetsPart1Js },
        {
          name: 'data/direct-messages.js',
          content: `window.YTD.direct_messages.part0 = "BROKEN_${SENTINEL_DM}";`,
        },
        { name: 'data/tweets_media/clip.mp4', content: new Uint8Array([0, 1, 2, 3, 4]), method: 0 },
      ]),
    );

    const beforeEntries = await readdir(workDir);
    const res = runCliSubprocess(
      ['--input', zipPath, '--date', '2026-12-31', '--time-zone', 'UTC'],
      workDir,
    );
    const afterEntries = await readdir(workDir);

    expect(res.exitCode).toBe(0);
    expect(afterEntries).toEqual(beforeEntries);

    const report = assertStrictWhitelistAndZeroLeakage(res.stdout, res.stderr, [zipPath]);
    expect(report).toEqual({
      status: 'PASS',
      code: 'OK',
      inputKind: 'zip',
      counts: {
        shardFiles: 3,
        rawTweets: 14,
        acceptedPosts: 7,
        selfOriginalPosts: 5,
        selfThreadPosts: 1,
        selfQuotePosts: 1,
        deduplicatedTweets: 1,
        rejectedTweets: 6,
        rejectedMalformed: 1,
        rejectedForeignAuthor: 1,
        rejectedInvalidDate: 1,
        rejectedPureRepost: 1,
        rejectedReplyToOther: 1,
        rejectedUnconfirmedReply: 1,
        batchCount: 1,
        reimportAdded: 0,
        reimportMutated: 0,
        recallYears: 3,
        recallPosts: 5,
        recallPages: 1,
      },
    });
  });

  it('produces identical counts on extracted data/ directory and flat shard directory without traversing subfolders', async () => {
    const workDir = await makeIsolatedDir();
    const shards = buildStandardSyntheticShards();
    const extractedRoot = join(workDir, 'extracted-archive');
    const dataDir = join(extractedRoot, 'data');
    const nestedTrapDir = join(dataDir, 'tweets_media', 'deep_personal_folder');
    await mkdir(nestedTrapDir, { recursive: true });

    await writeFile(join(dataDir, 'account.js'), shards.accountJs);
    await writeFile(join(dataDir, 'tweets.js'), shards.tweetsPart0Js);
    await writeFile(join(dataDir, 'tweets-part1.js'), shards.tweetsPart1Js);
    // Unrelated DMs and nested trap files must never be opened or parsed.
    await writeFile(join(dataDir, 'direct-messages.js'), `{{UNPARSEABLE_${SENTINEL_DM}`);
    await writeFile(join(nestedTrapDir, 'account.js'), `{{TRAP_${SENTINEL_DM}`);
    await writeFile(join(nestedTrapDir, 'tweets.js'), `{{TRAP_${SENTINEL_DM}`);

    const rootReport = await runRecallArchiveAcceptance({
      inputPath: extractedRoot,
      date: '2026-12-31',
      timeZone: 'UTC',
    });
    const flatReport = await runRecallArchiveAcceptance({
      inputPath: dataDir,
      date: '2026-12-31',
      timeZone: 'UTC',
    });

    expect(rootReport.status).toBe('PASS');
    expect(rootReport.inputKind).toBe('directory');
    expect(rootReport.counts.acceptedPosts).toBe(7);
    expect(rootReport.counts.recallYears).toBe(3);
    expect(rootReport.counts.recallPosts).toBe(5);
    expect(flatReport).toEqual(rootReport);
  });

  it('supports default current-day CLI invocation, legacy tweet.js shards, and excerpt-vs-full duplicate merge', async () => {
    const workDir = await makeIsolatedDir();
    const nowDate = new Date();
    const utcMonthNames = [
      'Jan',
      'Feb',
      'Mar',
      'Apr',
      'May',
      'Jun',
      'Jul',
      'Aug',
      'Sep',
      'Oct',
      'Nov',
      'Dec',
    ] as const;
    const weekdayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
    const pastYear = nowDate.getUTCFullYear() - 2;
    const targetMonthIdx = nowDate.getUTCMonth();
    const targetDay =
      targetMonthIdx === 1 && nowDate.getUTCDate() === 29 ? 28 : nowDate.getUTCDate();
    const pastDateObj = new Date(Date.UTC(pastYear, targetMonthIdx, targetDay, 10, 20, 0));
    const createdAtSameMonthDay = `${weekdayNames[pastDateObj.getUTCDay()]} ${utcMonthNames[targetMonthIdx]} ${String(targetDay).padStart(2, '0')} 10:20:00 +0000 ${pastYear}`;

    const legacyZipPath = join(workDir, 'legacy-today.zip');
    await writeFile(
      legacyZipPath,
      buildSyntheticZipBytes([
        { name: 'data/account.js', content: makeAccountShard() },
        {
          name: 'data/tweet.js',
          content: makeTweetsShard(
            0,
            [
              {
                tweet: {
                  id_str: '4100000001',
                  created_at: createdAtSameMonthDay,
                  full_text: `${SENTINEL_BODY} short`,
                  truncated: true,
                  retweeted: false,
                  entities: { user_mentions: [], urls: [] },
                },
              },
            ],
            'tweet',
          ),
        },
        {
          name: 'data/tweet-part1.js',
          content: makeTweetsShard(
            1,
            [
              {
                tweet: {
                  id_str: '4100000001',
                  created_at: createdAtSameMonthDay,
                  full_text: `${SENTINEL_BODY} complete archived body preserved on deduplication`,
                  truncated: false,
                  retweeted: false,
                  entities: { user_mentions: [], urls: [] },
                },
              },
            ],
            'tweet',
          ),
        },
      ]),
    );

    const cliArgs =
      nowDate.getUTCMonth() === 1 && nowDate.getUTCDate() === 29
        ? [legacyZipPath, '--month-day', '02-28', '--time-zone', 'UTC']
        : [legacyZipPath, '--time-zone', 'UTC'];
    const cliRes = runCliSubprocess(cliArgs, workDir);
    expect(cliRes.exitCode).toBe(0);
    const report = assertStrictWhitelistAndZeroLeakage(cliRes.stdout, cliRes.stderr, [
      legacyZipPath,
    ]);
    expect(report).toEqual({
      status: 'PASS',
      code: 'OK',
      inputKind: 'zip',
      counts: {
        shardFiles: 3,
        rawTweets: 2,
        acceptedPosts: 1,
        selfOriginalPosts: 1,
        selfThreadPosts: 0,
        selfQuotePosts: 0,
        deduplicatedTweets: 1,
        rejectedTweets: 0,
        rejectedMalformed: 0,
        rejectedForeignAuthor: 0,
        rejectedInvalidDate: 0,
        rejectedPureRepost: 0,
        rejectedReplyToOther: 0,
        rejectedUnconfirmedReply: 0,
        batchCount: 1,
        reimportAdded: 0,
        reimportMutated: 0,
        recallYears: 1,
        recallPosts: 1,
        recallPages: 1,
      },
    });
  });

  it('handles replayable --month-day, leap-day rules, timezone civil-date boundaries, and >200 batch / >20 page recall', async () => {
    const workDir = await makeIsolatedDir();
    const shards = buildStandardSyntheticShards();
    const zipPath = join(workDir, 'replay.zip');
    await writeFile(
      zipPath,
      buildSyntheticZipBytes([
        { name: 'data/account.js', content: shards.accountJs },
        { name: 'data/tweets.js', content: shards.tweetsPart0Js },
        { name: 'data/tweets-part1.js', content: shards.tweetsPart1Js },
      ]),
    );

    // Non-leap year 2027 must not borrow Feb 28 or Mar 1 for 2024-02-29.
    const feb28 = await runRecallArchiveAcceptance({
      inputPath: zipPath,
      date: '2027-02-28',
      timeZone: 'UTC',
    });
    const mar01 = await runRecallArchiveAcceptance({
      inputPath: zipPath,
      date: '2027-03-01',
      timeZone: 'UTC',
    });
    const leap2028 = await runRecallArchiveAcceptance({
      inputPath: zipPath,
      date: '2028-02-29',
      timeZone: 'UTC',
    });
    const leapMonthDayFrom2027 = await runRecallArchiveAcceptance({
      inputPath: zipPath,
      monthDay: '02-29',
      timeZone: 'UTC',
      nowMs: Date.parse('2027-01-01T04:00:00Z'),
    });

    expect(feb28).toMatchObject({ status: 'PASS', counts: { recallYears: 0, recallPosts: 0 } });
    expect(mar01).toMatchObject({ status: 'PASS', counts: { recallYears: 0, recallPosts: 0 } });
    expect(leap2028).toMatchObject({ status: 'PASS', counts: { recallYears: 1, recallPosts: 1 } });
    expect(leapMonthDayFrom2027).toMatchObject({
      status: 'PASS',
      counts: { recallYears: 1, recallPosts: 1 },
    });

    // 2025-12-31T18:30:00Z becomes 2026-01-01 in Asia/Shanghai (+08:00), shifting 1 post across New Year.
    const shanghaiDec31 = await runRecallArchiveAcceptance({
      inputPath: zipPath,
      date: '2026-12-31',
      timeZone: 'Asia/Shanghai',
    });
    const shanghaiJan01 = await runRecallArchiveAcceptance({
      inputPath: zipPath,
      date: '2027-01-01',
      timeZone: 'Asia/Shanghai',
    });
    const negOffsetArgs = await runRecallArchiveCli([
      zipPath,
      '--month-day',
      '12-31',
      '--time-zone',
      '-05:00',
    ]);

    expect(shanghaiDec31.counts.recallPosts).toBe(4);
    expect(shanghaiJan01.counts.recallPosts).toBe(1);
    expect(negOffsetArgs.status).toBe('PASS');

    // Multi-batch (215 posts -> 2 batches) and multi-page (25 same-day posts across 5 past years -> 2 pages).
    const bulkTweets: unknown[] = [];
    for (let idx = 0; idx < 215; idx += 1) {
      const isSameDay = idx < 25;
      const year = isSameDay ? 2021 + (idx % 5) : 2024;
      const monthName = isSameDay ? 'Jun' : 'Aug';
      const dayNum = isSameDay ? '15' : String(1 + (idx % 20)).padStart(2, '0');
      const hour = String(idx % 24).padStart(2, '0');
      bulkTweets.push({
        tweet: {
          id_str: String(5_000_000 + idx),
          created_at: `Sat ${monthName} ${dayNum} ${hour}:10:00 +0000 ${year}`,
          full_text: `Synthetic bulk post ${idx}`,
          retweeted: false,
          entities: { user_mentions: [], urls: [] },
        },
      });
    }

    const bulkZipPath = join(workDir, 'bulk.zip');
    await writeFile(
      bulkZipPath,
      buildSyntheticZipBytes([
        { name: 'data/account.js', content: makeAccountShard() },
        { name: 'data/tweets.js', content: makeTweetsShard(0, bulkTweets) },
      ]),
    );

    const bulkReport = await runRecallArchiveAcceptance({
      inputPath: bulkZipPath,
      date: '2026-06-15',
      timeZone: 'UTC',
    });
    expect(bulkReport).toMatchObject({
      status: 'PASS',
      code: 'OK',
      counts: {
        acceptedPosts: 215,
        batchCount: 2,
        reimportAdded: 0,
        reimportMutated: 0,
        recallYears: 5,
        recallPosts: 25,
        recallPages: 2,
      },
    });
  });

  it('rejects bad CLI args, single shard without account, nested ZIP in folder, corruption, duplicates, and symlinks with zero leakage', async () => {
    const workDir = await makeIsolatedDir();
    const shards = buildStandardSyntheticShards();

    // 1. CLI argument failures
    for (const [args, expectedCode] of [
      [[], 'MISSING_INPUT'],
      [['a.zip', 'b.zip'], 'MULTIPLE_INPUTS'],
      [['--input', 'a.zip', 'b.zip'], 'MULTIPLE_INPUTS'],
      [['--unknown-flag', 'a.zip'], 'INVALID_ARGS'],
      [['--date', '--input', 'a.zip'], 'INVALID_ARGS'],
      [[join(workDir, 'missing.zip')], 'INPUT_NOT_FOUND'],
    ] as const) {
      const cliRes = runCliSubprocess(args, workDir);
      expect(cliRes.exitCode).toBe(1);
      const parsed = assertStrictWhitelistAndZeroLeakage(cliRes.stdout, cliRes.stderr);
      expect(parsed.status).toBe('FAIL');
      expect(parsed.code).toBe(expectedCode);
    }

    // 2. Single extracted file selection must NOT read sibling account.js in the same directory.
    const singleFileDir = join(workDir, 'single-file-check');
    await mkdir(singleFileDir, { recursive: true });
    await writeFile(join(singleFileDir, 'account.js'), shards.accountJs);
    const loneTweetsPath = join(singleFileDir, 'tweets.js');
    await writeFile(loneTweetsPath, shards.tweetsPart0Js);

    const loneFileReport = await runRecallArchiveAcceptance({ inputPath: loneTweetsPath });
    expect(loneFileReport).toMatchObject({ status: 'FAIL', code: 'MISSING_ACCOUNT_FILE' });

    // 3. Directory containing a .zip must NOT auto-select or unzip the .zip.
    const dirWithZip = join(workDir, 'dir-with-zip');
    await mkdir(dirWithZip, { recursive: true });
    await writeFile(
      join(dirWithZip, 'archive.zip'),
      buildSyntheticZipBytes([
        { name: 'data/account.js', content: shards.accountJs },
        { name: 'data/tweets.js', content: shards.tweetsPart0Js },
      ]),
    );
    const dirZipReport = await runRecallArchiveAcceptance({ inputPath: dirWithZip });
    expect(dirZipReport).toMatchObject({ status: 'FAIL', code: 'MIXED_ARCHIVE_INPUT' });

    // 4. Invalid calendar date, invalid month-day, conflicting date+monthDay, invalid timezone.
    const validZipPath = join(dirWithZip, 'archive.zip');
    expect(
      await runRecallArchiveAcceptance({ inputPath: validZipPath, date: '2027-02-29' }),
    ).toMatchObject({ status: 'FAIL', code: 'INVALID_LOCAL_DATE' });
    expect(
      await runRecallArchiveAcceptance({ inputPath: validZipPath, monthDay: '02-30' }),
    ).toMatchObject({ status: 'FAIL', code: 'INVALID_MONTH_DAY' });
    expect(
      await runRecallArchiveAcceptance({
        inputPath: validZipPath,
        date: '2026-12-31',
        monthDay: '01-01',
      }),
    ).toMatchObject({ status: 'FAIL', code: 'CONFLICTING_DATE_ARGS' });
    expect(
      await runRecallArchiveAcceptance({ inputPath: validZipPath, timeZone: 'Mars/Olympus' }),
    ).toMatchObject({ status: 'FAIL', code: 'INVALID_TIME_ZONE' });

    // 5. Corrupted ZIP stream & non-ZIP bytes
    const corruptZipPath = join(workDir, 'corrupt.zip');
    await writeFile(
      corruptZipPath,
      buildSyntheticZipBytes([
        { name: 'data/account.js', content: shards.accountJs },
        { name: 'data/tweets.js', content: shards.tweetsPart0Js, corruptPayloadByte: true },
      ]),
    );
    const corruptCli = runCliSubprocess([corruptZipPath], workDir);
    expect(corruptCli.exitCode).toBe(1);
    expect(
      assertStrictWhitelistAndZeroLeakage(corruptCli.stdout, corruptCli.stderr, [corruptZipPath]),
    ).toMatchObject({ status: 'FAIL', code: 'CORRUPT_ZIP_ENTRY' });

    const truncatedZipPath = join(workDir, 'truncated.zip');
    await writeFile(truncatedZipPath, `NOT_A_ZIP_${SENTINEL_BODY}`);
    expect(await runRecallArchiveAcceptance({ inputPath: truncatedZipPath })).toMatchObject({
      status: 'FAIL',
      code: 'INVALID_ZIP_FORMAT',
    });

    // 6. Malicious script wrapper (zero eval), broken JSON, & duplicate shard slots
    const scriptZipPath = join(workDir, 'script-payload.zip');
    await writeFile(
      scriptZipPath,
      buildSyntheticZipBytes([
        { name: 'data/account.js', content: shards.accountJs },
        {
          name: 'data/tweets.js',
          content: `window.YTD.tweets.part0 = (() => { throw new Error("${SENTINEL_BODY}"); })();`,
        },
      ]),
    );
    const scriptCli = runCliSubprocess([scriptZipPath], workDir);
    expect(scriptCli.exitCode).toBe(1);
    expect(
      assertStrictWhitelistAndZeroLeakage(scriptCli.stdout, scriptCli.stderr, [scriptZipPath]),
    ).toMatchObject({ status: 'FAIL', code: 'INVALID_ARCHIVE_WRAPPER' });

    const brokenJsonZipPath = join(workDir, 'broken-json.zip');
    await writeFile(
      brokenJsonZipPath,
      buildSyntheticZipBytes([
        { name: 'data/account.js', content: shards.accountJs },
        {
          name: 'data/tweets.js',
          content: `window.YTD.tweets.part0 = [{ unquoted: "${SENTINEL_BODY}" }];`,
        },
      ]),
    );
    expect(await runRecallArchiveAcceptance({ inputPath: brokenJsonZipPath })).toMatchObject({
      status: 'FAIL',
      code: 'INVALID_ARCHIVE_JSON',
    });

    const duplicateZipPath = join(workDir, 'duplicate-slot.zip');
    await writeFile(
      duplicateZipPath,
      buildSyntheticZipBytes([
        { name: 'data/account.js', content: shards.accountJs },
        { name: 'data/tweets.js', content: shards.tweetsPart0Js },
        { name: 'data/tweet.js', content: makeTweetsShard(0, [], 'tweet') },
      ]),
    );
    expect(await runRecallArchiveAcceptance({ inputPath: duplicateZipPath })).toMatchObject({
      status: 'FAIL',
      code: 'DUPLICATE_ARCHIVE_FILE',
    });

    // 7. Symlinked shard inside extracted directory & symlinked top-level zip
    const symlinkArchiveDir = join(workDir, 'symlink-dir');
    await mkdir(join(symlinkArchiveDir, 'data'), { recursive: true });
    await writeFile(join(symlinkArchiveDir, 'data', 'account.js'), shards.accountJs);
    await symlink(loneTweetsPath, join(symlinkArchiveDir, 'data', 'tweets.js'));
    expect(await runRecallArchiveAcceptance({ inputPath: symlinkArchiveDir })).toMatchObject({
      status: 'FAIL',
      code: 'UNSAFE_ARCHIVE_ENTRY',
    });

    const symlinkZipPath = join(workDir, 'linked.zip');
    await symlink(validZipPath, symlinkZipPath);
    expect(await runRecallArchiveAcceptance({ inputPath: symlinkZipPath })).toMatchObject({
      status: 'FAIL',
      code: 'UNSAFE_ARCHIVE_ENTRY',
    });

    // 8. Report sanitizer strips unknown properties, negative/NaN counts, and arbitrary codes/paths
    const hostileSerialized = formatRecallArchiveReport({
      status: 'FAIL',
      code: `${SENTINEL_PATH_SEGMENT}/leak`,
      inputKind: zipPathLike(),
      secretText: SENTINEL_BODY,
      stack: `Error: ${SENTINEL_DM}\n    at /private/path.js:1:1`,
      counts: {
        rawTweets: -9,
        acceptedPosts: Number.NaN,
        shardFiles: 3,
        injectedKey: SENTINEL_ACCOUNT_ID,
      },
    });
    expect( sanitizeRecallArchiveReport(JSON.parse(hostileSerialized)) ).toMatchObject({
      status: 'FAIL',
      code: 'INTERNAL_ERROR',
      inputKind: 'none',
      counts: {
        shardFiles: 3,
        rawTweets: 0,
        acceptedPosts: 0,
      },
    });
    assertStrictWhitelistAndZeroLeakage(`${hostileSerialized}\n`, '');
  });
});

function zipPathLike(): string {
  return `${SENTINEL_PATH_SEGMENT}/archive.zip`;
}
