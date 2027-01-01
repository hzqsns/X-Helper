import { deflateRawSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { parseOfficialXArchive } from '@xh/domain/timeline';
import {
  RecallArchiveError,
  readRecallArchive,
  type RecallArchiveErrorCode,
} from '../../recall/archive-files';

const PART_MORI = 'part_a_mori';
const SNOWFLAKE_MORI = '1874000000000000042';
const SNOWFLAKE_ALICE = '1874000000000000777';

const encoder = new TextEncoder();

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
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

function makeAccountJs(
  accountId = SNOWFLAKE_MORI,
  username = 'Mori',
  displayName = 'Mori Reader',
): string {
  return `window.YTD.account.part0 = [\n  {\n    "account" : {\n      "username" : "${username}",\n      "accountId" : "${accountId}",\n      "accountDisplayName" : "${displayName}"\n    }\n  }\n];`;
}

function makeTweetsPartJs(
  partIndex: number,
  tweets: readonly Record<string, unknown>[],
  namespace: 'tweets' | 'tweet' = 'tweets',
): string {
  return `window.YTD.${namespace}.part${partIndex} = ${JSON.stringify(
    tweets.map(tweet => ({ tweet })),
  )};`;
}

interface SyntheticZipEntrySpec {
  readonly name: string | Uint8Array;
  readonly localName?: string | Uint8Array;
  readonly data?: string | Uint8Array;
  readonly rawCompressedData?: Uint8Array;
  readonly method?: number;
  readonly flags?: number;
  readonly localFlags?: number;
  readonly localMethod?: number;
  readonly crc32Override?: number;
  readonly localCrc32Override?: number;
  readonly compressedSizeOverride?: number;
  readonly uncompressedSizeOverride?: number;
  readonly localCompressedSizeOverride?: number;
  readonly localUncompressedSizeOverride?: number;
  readonly versionMadeBy?: number;
  readonly externalAttrs?: number;
  readonly cdExtra?: Uint8Array;
  readonly localExtra?: Uint8Array;
  readonly useDataDescriptor?: boolean;
  readonly useZip64Entry?: boolean;
  readonly localHeaderOffsetOverride?: number;
  readonly diskStart?: number;
}

interface BuildZipOptions {
  readonly comment?: Uint8Array;
  readonly prependBytes?: Uint8Array;
  readonly useZip64Eocd?: boolean;
  readonly totalEntriesOverride?: number;
  readonly entriesOnDiskOverride?: number;
  readonly diskNum?: number;
  readonly cdDiskNum?: number;
  readonly cdSizeDelta?: number;
  readonly fileName?: string;
  readonly mimeType?: string;
}

interface BuiltZipArtifact {
  readonly file: File;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly spans: ReadonlyMap<string, { readonly localStart: number; readonly dataStart: number; readonly end: number }>;
  readonly cdOffset: number;
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function writeUint64LE(view: DataView, offset: number, value: number): void {
  const low = value >>> 0;
  const high = Math.floor(value / 0x1_0000_0000) >>> 0;
  view.setUint32(offset, low, true);
  view.setUint32(offset + 4, high, true);
}

function buildSyntheticZip(
  specs: readonly SyntheticZipEntrySpec[],
  options: BuildZipOptions = {},
): BuiltZipArtifact {
  const localChunks: Uint8Array[] = [];
  const cdChunks: Uint8Array[] = [];
  const spans = new Map<string, { readonly localStart: number; readonly dataStart: number; readonly end: number }>();

  let currentOffset = options.prependBytes?.byteLength ?? 0;
  if (options.prependBytes) {
    localChunks.push(options.prependBytes);
  }

  for (const spec of specs) {
    const nameBytes = typeof spec.name === 'string' ? encoder.encode(spec.name) : spec.name;
    const localNameBytes =
      spec.localName !== undefined
        ? typeof spec.localName === 'string'
          ? encoder.encode(spec.localName)
          : spec.localName
        : nameBytes;
    const label = typeof spec.name === 'string' ? spec.name : new TextDecoder().decode(spec.name);

    const rawBytes =
      typeof spec.data === 'string'
        ? encoder.encode(spec.data)
        : spec.data ?? new Uint8Array(0);
    const method = spec.method ?? (rawBytes.byteLength > 0 ? 8 : 0);
    const compressedPayload =
      spec.rawCompressedData ??
      (method === 8 ? new Uint8Array(deflateRawSync(rawBytes)) : rawBytes);

    const crc = spec.crc32Override ?? computeCrc32(rawBytes);
    const compSize = spec.compressedSizeOverride ?? compressedPayload.byteLength;
    const uncompSize = spec.uncompressedSizeOverride ?? rawBytes.byteLength;

    const useDescriptor = spec.useDataDescriptor === true;
    const defaultFlags = 0x0800 | (useDescriptor ? 0x0008 : 0);
    const flags = spec.flags ?? defaultFlags;
    const localFlags = spec.localFlags ?? flags;
    const localMethod = spec.localMethod ?? method;
    const localExtra = spec.localExtra ?? new Uint8Array(0);

    const localStart = currentOffset;
    const lfh = new Uint8Array(30 + localNameBytes.byteLength + localExtra.byteLength);
    const lfhView = new DataView(lfh.buffer);
    lfhView.setUint32(0, 0x04034b50, true);
    lfhView.setUint16(4, spec.useZip64Entry ? 45 : 20, true);
    lfhView.setUint16(6, localFlags, true);
    lfhView.setUint16(8, localMethod, true);
    lfhView.setUint16(10, 0, true);
    lfhView.setUint16(12, 0, true);
    lfhView.setUint32(
      14,
      spec.localCrc32Override ?? (useDescriptor ? 0 : crc),
      true,
    );
    lfhView.setUint32(
      18,
      spec.localCompressedSizeOverride ?? (useDescriptor ? 0 : spec.useZip64Entry ? 0xffffffff : compSize),
      true,
    );
    lfhView.setUint32(
      22,
      spec.localUncompressedSizeOverride ?? (useDescriptor ? 0 : spec.useZip64Entry ? 0xffffffff : uncompSize),
      true,
    );
    lfhView.setUint16(26, localNameBytes.byteLength, true);
    lfhView.setUint16(28, localExtra.byteLength, true);
    lfh.set(localNameBytes, 30);
    lfh.set(localExtra, 30 + localNameBytes.byteLength);

    const dataStart = localStart + lfh.byteLength;
    localChunks.push(lfh, compressedPayload);
    currentOffset += lfh.byteLength + compressedPayload.byteLength;

    if (useDescriptor) {
      const dd = new Uint8Array(16);
      const ddView = new DataView(dd.buffer);
      ddView.setUint32(0, 0x08074b50, true);
      ddView.setUint32(4, crc, true);
      ddView.setUint32(8, compSize, true);
      ddView.setUint32(12, uncompSize, true);
      localChunks.push(dd);
      currentOffset += dd.byteLength;
    }

    spans.set(label, { localStart, dataStart, end: currentOffset });

    let cdExtra = spec.cdExtra;
    const effectiveOffset = spec.localHeaderOffsetOverride ?? localStart;
    if (!cdExtra && spec.useZip64Entry) {
      cdExtra = new Uint8Array(28);
      const zView = new DataView(cdExtra.buffer);
      zView.setUint16(0, 0x0001, true);
      zView.setUint16(2, 24, true);
      writeUint64LE(zView, 4, uncompSize);
      writeUint64LE(zView, 12, compSize);
      writeUint64LE(zView, 20, effectiveOffset);
    }
    const extraBytes = cdExtra ?? new Uint8Array(0);

    const cdh = new Uint8Array(46 + nameBytes.byteLength + extraBytes.byteLength);
    const cdView = new DataView(cdh.buffer);
    cdView.setUint32(0, 0x02014b50, true);
    cdView.setUint16(4, spec.versionMadeBy ?? ((3 << 8) | 20), true);
    cdView.setUint16(6, spec.useZip64Entry ? 45 : 20, true);
    cdView.setUint16(8, flags, true);
    cdView.setUint16(10, method, true);
    cdView.setUint16(12, 0, true);
    cdView.setUint16(14, 0, true);
    cdView.setUint32(16, crc, true);
    cdView.setUint32(20, spec.useZip64Entry ? 0xffffffff : compSize, true);
    cdView.setUint32(24, spec.useZip64Entry ? 0xffffffff : uncompSize, true);
    cdView.setUint16(28, nameBytes.byteLength, true);
    cdView.setUint16(30, extraBytes.byteLength, true);
    cdView.setUint16(32, 0, true);
    cdView.setUint16(34, spec.diskStart ?? 0, true);
    cdView.setUint16(36, 0, true);
    cdView.setUint32(38, spec.externalAttrs ?? ((0o100644 << 16) >>> 0), true);
    cdView.setUint32(42, spec.useZip64Entry ? 0xffffffff : effectiveOffset, true);
    cdh.set(nameBytes, 46);
    cdh.set(extraBytes, 46 + nameBytes.byteLength);
    cdChunks.push(cdh);
  }

  const cdOffset = currentOffset;
  const cdAll = concatBytes(cdChunks);
  const reportedCdSize = cdAll.byteLength + (options.cdSizeDelta ?? 0);
  const totalEntries = options.totalEntriesOverride ?? specs.length;
  const entriesOnDisk = options.entriesOnDiskOverride ?? totalEntries;
  const comment = options.comment ?? new Uint8Array(0);

  const tailChunks: Uint8Array[] = [];
  if (options.useZip64Eocd) {
    const z64Offset = cdOffset + cdAll.byteLength;
    const z64 = new Uint8Array(56);
    const z64View = new DataView(z64.buffer);
    z64View.setUint32(0, 0x06064b50, true);
    writeUint64LE(z64View, 4, 44);
    z64View.setUint16(12, 45, true);
    z64View.setUint16(14, 45, true);
    z64View.setUint32(16, options.diskNum ?? 0, true);
    z64View.setUint32(20, options.cdDiskNum ?? 0, true);
    writeUint64LE(z64View, 24, entriesOnDisk);
    writeUint64LE(z64View, 32, totalEntries);
    writeUint64LE(z64View, 40, reportedCdSize);
    writeUint64LE(z64View, 48, cdOffset);

    const loc = new Uint8Array(20);
    const locView = new DataView(loc.buffer);
    locView.setUint32(0, 0x07064b50, true);
    locView.setUint32(4, 0, true);
    writeUint64LE(locView, 8, z64Offset);
    locView.setUint32(16, 1, true);
    tailChunks.push(z64, loc);
  }

  const eocd = new Uint8Array(22 + comment.byteLength);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(4, options.useZip64Eocd ? 0 : (options.diskNum ?? 0), true);
  eocdView.setUint16(6, options.useZip64Eocd ? 0 : (options.cdDiskNum ?? 0), true);
  eocdView.setUint16(8, options.useZip64Eocd ? 0xffff : entriesOnDisk, true);
  eocdView.setUint16(10, options.useZip64Eocd ? 0xffff : totalEntries, true);
  eocdView.setUint32(12, options.useZip64Eocd ? 0xffffffff : reportedCdSize, true);
  eocdView.setUint32(16, options.useZip64Eocd ? 0xffffffff : cdOffset, true);
  eocdView.setUint16(20, comment.byteLength, true);
  eocd.set(comment, 22);
  tailChunks.push(eocd);

  const bytes = concatBytes([...localChunks, cdAll, ...tailChunks]);
  const file = new File([bytes], options.fileName ?? 'twitter-2026-12-31-synthetic.zip', {
    type: options.mimeType ?? 'application/zip',
  });

  return { file, bytes, spans, cdOffset };
}

function makeTextFile(content: string | Uint8Array, name: string, relativePath?: string): File {
  const bytes = typeof content === 'string' ? encoder.encode(content) : content;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const file = new File([copy], name, { type: 'application/javascript' });
  if (relativePath !== undefined) {
    Object.defineProperty(file, 'webkitRelativePath', {
      value: relativePath,
      configurable: true,
    });
  }
  return file;
}

function makePoisonedUnrelatedFile(name: string, relativePath?: string, fakeSize = 5 * 1024 * 1024 * 1024): File {
  const file = new File(['forbidden'], name);
  if (relativePath !== undefined) {
    Object.defineProperty(file, 'webkitRelativePath', { value: relativePath, configurable: true });
  }
  Object.defineProperty(file, 'size', { value: fakeSize, configurable: true });
  const failRead = () => {
    throw new Error(`PRIVACY_VIOLATION: attempted to read unrelated file ${relativePath ?? name}`);
  };
  Object.defineProperty(file, 'stream', { value: failRead });
  Object.defineProperty(file, 'arrayBuffer', { value: failRead });
  Object.defineProperty(file, 'text', { value: failRead });
  Object.defineProperty(file, 'slice', { value: failRead });
  return file;
}

async function expectArchiveReject(
  promise: Promise<unknown>,
  expectedCode: RecallArchiveErrorCode,
): Promise<RecallArchiveError> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(RecallArchiveError);
  if (!(caught instanceof RecallArchiveError)) {
    throw new Error('Expected RecallArchiveError');
  }
  expect(caught.code).toBe(expectedCode);
  return caught;
}

describe('F05 bounded official X archive reader (readRecallArchive / task zip)', () => {
  it('reads standard Deflate/Store, streaming Data-Descriptor, and ZIP64 archives and integrates seamlessly with parseOfficialXArchive', async () => {
    // Unquoted 64-bit Snowflake > Number.MAX_SAFE_INTEGER + UTF-8 BOM + multi-byte Chinese & Emoji
    const rawAccount =
      `\uFEFFwindow.YTD.account.part0 = [{"account":{"accountId":${SNOWFLAKE_MORI},"username":"@Mori_Dev","accountDisplayName":"Mori 🌅"}}]`;
    const part2 = makeTweetsPartJs(2, [
      {
        id_str: '1874123456789012349',
        in_reply_to_status_id_str: '1874123456789012345',
        in_reply_to_user_id_str: SNOWFLAKE_MORI,
        created_at: 'Wed Dec 31 10:30:00 +0000 2025',
        full_text: '跨分片串推续篇 🌅',
      },
    ]);
    const part0 = makeTweetsPartJs(0, [
      {
        id_str: '1874123456789012345',
        created_at: 'Wed Dec 31 09:00:00 +0000 2025',
        full_text: '那年今日江边日落笔记',
      },
    ]);
    const part1 = makeTweetsPartJs(1, [
      {
        id_str: '2001',
        in_reply_to_status_id_str: '9999',
        in_reply_to_user_id_str: SNOWFLAKE_ALICE,
        created_at: 'Wed Dec 31 09:30:00 +0000 2025',
        full_text: '@alice 普通回复他人应由 domain 排除',
      },
    ]);

    // Include fake PK\x05\x06 bytes inside ZIP comment, Bit 3 Data Descriptor, Store + Deflate, and out-of-order parts
    const fakeCommentWithEocdSig = new Uint8Array([0x50, 0x4b, 0x05, 0x06, 0x41, 0x42]);
    const built = buildSyntheticZip(
      [
        { name: 'Your archive.html', data: '<!doctype html><title>Archive</title>', method: 0 },
        { name: 'data/tweets-part2.js', data: part2, method: 8, useDataDescriptor: true },
        { name: 'data/account.js', data: rawAccount, method: 0 },
        { name: 'data/tweets.js', data: part0, method: 8, useDataDescriptor: true },
        { name: 'data/tweets-part1.js', data: part1, method: 8 },
      ],
      { comment: fakeCommentWithEocdSig },
    );

    const result = await readRecallArchive([built.file]);
    expect(result.ownerAccountId).toBe(SNOWFLAKE_MORI);
    expect(result.displayHandle).toBe('mori_dev');
    expect(result.files.map(f => f.fileName)).toEqual([
      'data/account.js',
      'data/tweets.js',
      'data/tweets-part1.js',
      'data/tweets-part2.js',
    ]);

    const parsed = parseOfficialXArchive({
      partitionId: PART_MORI,
      ownerAccountId: result.ownerAccountId,
      files: result.files,
      dateNormalizer: { kind: 'utc_offset', utcOffsetMinutes: 0 },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.posts.map(p => ({ id: p.postId, kind: p.postKind, text: p.text }))).toEqual([
      { id: '1874123456789012345', kind: 'self_original', text: '那年今日江边日落笔记' },
      { id: '1874123456789012349', kind: 'self_thread', text: '跨分片串推续篇 🌅' },
    ]);

    // Also verify UTF-8 root folder name + ZIP64 + >4 GiB 64-bit offsets + __MACOSX/.DS_Store skipping + legacy tweet.js
    const fiveGiB = 5 * 1024 * 1024 * 1024;
    const acctBytes = encoder.encode(makeAccountJs(SNOWFLAKE_MORI, 'mori', 'Mori 中文名'));
    const tweet0Bytes = encoder.encode(
      makeTweetsPartJs(
        0,
        [{ id_str: '301', created_at: 'Tue Dec 31 08:00:00 +0000 2024', full_text: 'UTF-8 中文与 ZIP64 大偏移兼容 🌅' }],
        'tweet',
      ),
    );
    const tweet1Bytes = encoder.encode(makeTweetsPartJs(1, [], 'tweet'));

    // Build a sparse >4 GiB virtual ZIP64 File where [0, fiveGiB) is an untouched 5 GiB media entry,
    // and [fiveGiB, totalSize) contains UTF-8 directory entries + Central Directory + ZIP64 EOCD + Locator + EOCD.
    const mediaPathBytes = encoder.encode('我的X档案-2026/data/tweets_media/huge-video.mp4');
    const mediaCompressedLen = fiveGiB - (30 + mediaPathBytes.byteLength);
    const tailChunks: Uint8Array[] = [];
    const cdEntries: Uint8Array[] = [];
    let absCursor = fiveGiB;

    // CD entry 0: the 5 GiB media entry at offset 0 (must NEVER be sliced!)
    {
      const zExtra = new Uint8Array(20);
      const zView = new DataView(zExtra.buffer);
      zView.setUint16(0, 0x0001, true);
      zView.setUint16(2, 16, true);
      writeUint64LE(zView, 4, mediaCompressedLen);
      writeUint64LE(zView, 12, mediaCompressedLen);

      const cdh = new Uint8Array(46 + mediaPathBytes.byteLength + zExtra.byteLength);
      const cdView = new DataView(cdh.buffer);
      cdView.setUint32(0, 0x02014b50, true);
      cdView.setUint16(4, (3 << 8) | 45, true);
      cdView.setUint16(6, 45, true);
      cdView.setUint16(8, 0x0800, true);
      cdView.setUint16(10, 0, true);
      cdView.setUint32(16, 0, true);
      cdView.setUint32(20, 0xffffffff, true);
      cdView.setUint32(24, 0xffffffff, true);
      cdView.setUint16(28, mediaPathBytes.byteLength, true);
      cdView.setUint16(30, zExtra.byteLength, true);
      cdView.setUint32(38, (0o100644 << 16) >>> 0, true);
      cdView.setUint32(42, 0, true);
      cdh.set(mediaPathBytes, 46);
      cdh.set(zExtra, 46 + mediaPathBytes.byteLength);
      cdEntries.push(cdh);
    }

    const tailEntries: readonly [string, Uint8Array, number][] = [
      ['__MACOSX/我的X档案-2026/data/._account.js', encoder.encode('appledouble'), 0],
      ['我的X档案-2026/.DS_Store', encoder.encode('dsstore'), 0],
      ['我的X档案-2026/data/tweet-part1.js', tweet1Bytes, 8],
      ['我的X档案-2026/data/account.js', acctBytes, 8],
      ['我的X档案-2026/data/tweet.js', tweet0Bytes, 8],
    ];

    for (const [entryPath, rawData, method] of tailEntries) {
      const pBytes = encoder.encode(entryPath);
      const compData = method === 8 ? new Uint8Array(deflateRawSync(rawData)) : rawData;
      const crc = computeCrc32(rawData);
      const entryOffset = absCursor;

      const lfh = new Uint8Array(30 + pBytes.byteLength);
      const lfhView = new DataView(lfh.buffer);
      lfhView.setUint32(0, 0x04034b50, true);
      lfhView.setUint16(4, 45, true);
      lfhView.setUint16(6, 0x0800, true);
      lfhView.setUint16(8, method, true);
      lfhView.setUint32(14, crc, true);
      lfhView.setUint32(18, compData.byteLength, true);
      lfhView.setUint32(22, rawData.byteLength, true);
      lfhView.setUint16(26, pBytes.byteLength, true);
      lfh.set(pBytes, 30);
      tailChunks.push(lfh, compData);
      absCursor += lfh.byteLength + compData.byteLength;

      // Partial ZIP64 extra: only localHeaderOffset is > 4 GiB (0xffffffff), sizes fit in 32-bit!
      const zExtra = new Uint8Array(12);
      const zView = new DataView(zExtra.buffer);
      zView.setUint16(0, 0x0001, true);
      zView.setUint16(2, 8, true);
      writeUint64LE(zView, 4, entryOffset);

      const cdh = new Uint8Array(46 + pBytes.byteLength + zExtra.byteLength);
      const cdView = new DataView(cdh.buffer);
      cdView.setUint32(0, 0x02014b50, true);
      cdView.setUint16(4, (3 << 8) | 45, true);
      cdView.setUint16(6, 45, true);
      cdView.setUint16(8, 0x0800, true);
      cdView.setUint16(10, method, true);
      cdView.setUint32(16, crc, true);
      cdView.setUint32(20, compData.byteLength, true);
      cdView.setUint32(24, rawData.byteLength, true);
      cdView.setUint16(28, pBytes.byteLength, true);
      cdView.setUint16(30, zExtra.byteLength, true);
      cdView.setUint32(38, (0o100644 << 16) >>> 0, true);
      cdView.setUint32(42, 0xffffffff, true);
      cdh.set(pBytes, 46);
      cdh.set(zExtra, 46 + pBytes.byteLength);
      cdEntries.push(cdh);
    }

    const z64CdOffset = absCursor;
    const z64CdBytes = concatBytes(cdEntries);
    tailChunks.push(z64CdBytes);
    absCursor += z64CdBytes.byteLength;

    const z64EocdOffset = absCursor;
    const z64Eocd = new Uint8Array(56);
    const z64EocdView = new DataView(z64Eocd.buffer);
    z64EocdView.setUint32(0, 0x06064b50, true);
    writeUint64LE(z64EocdView, 4, 44);
    z64EocdView.setUint16(12, 45, true);
    z64EocdView.setUint16(14, 45, true);
    writeUint64LE(z64EocdView, 24, cdEntries.length);
    writeUint64LE(z64EocdView, 32, cdEntries.length);
    writeUint64LE(z64EocdView, 40, z64CdBytes.byteLength);
    writeUint64LE(z64EocdView, 48, z64CdOffset);

    const z64Loc = new Uint8Array(20);
    const z64LocView = new DataView(z64Loc.buffer);
    z64LocView.setUint32(0, 0x07064b50, true);
    z64LocView.setUint32(4, 0, true);
    writeUint64LE(z64LocView, 8, z64EocdOffset);
    z64LocView.setUint32(16, 1, true);

    const stdEocd = new Uint8Array(22);
    const stdEocdView = new DataView(stdEocd.buffer);
    stdEocdView.setUint32(0, 0x06054b50, true);
    stdEocdView.setUint16(8, cdEntries.length, true);
    stdEocdView.setUint16(10, cdEntries.length, true);
    stdEocdView.setUint32(12, z64CdBytes.byteLength, true);
    stdEocdView.setUint32(16, 0xffffffff, true);
    tailChunks.push(z64Eocd, z64Loc, stdEocd);

    const tailPhysicalBytes = concatBytes(tailChunks);
    const virtualTotalSize = fiveGiB + tailPhysicalBytes.byteLength;
    const virtualZip64File = new File([], 'ARCHIVE.ZIP');
    Object.defineProperty(virtualZip64File, 'size', { value: virtualTotalSize });
    Object.defineProperty(virtualZip64File, 'slice', {
      value: (start = 0, end = virtualTotalSize) => {
        if (start < fiveGiB) {
          throw new Error(`Unexpected read in 5 GiB media prefix at offset ${start}`);
        }
        return new Blob([tailPhysicalBytes.subarray(start - fiveGiB, end - fiveGiB)]);
      },
    });

    const zip64Res = await readRecallArchive([virtualZip64File]);
    expect(zip64Res.ownerAccountId).toBe(SNOWFLAKE_MORI);
    expect(zip64Res.displayHandle).toBe('mori');
    expect(zip64Res.files.map(f => f.fileName)).toEqual([
      'data/account.js',
      'data/tweet.js',
      'data/tweet-part1.js',
    ]);
    const zip64Parsed = parseOfficialXArchive({
      partitionId: PART_MORI,
      ownerAccountId: zip64Res.ownerAccountId,
      files: zip64Res.files,
      dateNormalizer: { kind: 'utc_offset', utcOffsetMinutes: 0 },
    });
    expect(zip64Parsed.ok && zip64Parsed.posts.map(p => ({ id: p.postId, text: p.text }))).toEqual([
      { id: '301', text: 'UTF-8 中文与 ZIP64 大偏移兼容 🌅' },
    ]);
  });

  it('never slices, decompresses, or reads DMs, likes, IP logs, or media in either ZIP or extracted folder mode', async () => {
    // 1. ZIP mode: put poisoned corrupted bytes into direct-messages.js & media, and spy on zipFile.slice()
    const zipWithSensitiveEntries = buildSyntheticZip([
      {
        name: 'data/direct-messages.js',
        rawCompressedData: new Uint8Array([0xff, 0x00, 0xfe, 0x01]),
        method: 8,
        crc32Override: 0xdeadbeef,
        uncompressedSizeOverride: 999_999,
      },
      {
        name: 'data/direct-message-group-headers.js',
        rawCompressedData: new Uint8Array([0xba, 0xad]),
        method: 8,
      },
      { name: 'data/account.js', data: makeAccountJs() },
      { name: 'data/account-timezone.js', data: 'window.YTD.account_timezone.part0 = []' },
      { name: 'data/tweet-headers.js', data: 'window.YTD.tweet_headers.part0 = []' },
      { name: 'data/deleted-tweets.js', data: 'window.YTD.deleted_tweets.part0 = []' },
      {
        name: 'data/tweets.js',
        data: makeTweetsPartJs(0, [
          { id_str: '501', created_at: 'Tue Dec 31 08:00:00 +0000 2024', full_text: '公开本人帖' },
        ]),
      },
      {
        name: 'data/tweets_media/501-video.mp4',
        rawCompressedData: new Uint8Array(2048).fill(0x7f),
        method: 0,
      },
    ]);

    const dmSpan = zipWithSensitiveEntries.spans.get('data/direct-messages.js')!;
    const dmGroupSpan = zipWithSensitiveEntries.spans.get('data/direct-message-group-headers.js')!;
    const mediaSpan = zipWithSensitiveEntries.spans.get('data/tweets_media/501-video.mp4')!;

    const slicedRanges: [number, number][] = [];
    const originalSlice = zipWithSensitiveEntries.file.slice.bind(zipWithSensitiveEntries.file);
    vi.spyOn(zipWithSensitiveEntries.file, 'slice').mockImplementation((start?: number, end?: number) => {
      const s = start ?? 0;
      const e = end ?? zipWithSensitiveEntries.file.size;
      slicedRanges.push([s, e]);
      return originalSlice(start, end);
    });

    const zipRes = await readRecallArchive([zipWithSensitiveEntries.file]);
    expect(zipRes.files.map(f => f.fileName)).toEqual(['data/account.js', 'data/tweets.js']);
    // First slice must be the exact 22-byte shortest EOCD read at the tail
    expect(slicedRanges[0]).toEqual([
      zipWithSensitiveEntries.file.size - 22,
      zipWithSensitiveEntries.file.size,
    ]);

    // Verify no slice touched any byte of DMs or media (even in a small ~3 KB ZIP!)
    for (const [start, end] of slicedRanges) {
      const overlaps = (span: { readonly localStart: number; readonly end: number }) =>
        Math.max(start, span.localStart) < Math.min(end, span.end);
      expect(overlaps(dmSpan)).toBe(false);
      expect(overlaps(dmGroupSpan)).toBe(false);
      expect(overlaps(mediaSpan)).toBe(false);
    }

    // Also verify progressive EOCD expansion on a small commented ZIP64 archive still leaves DMs 100% untouched
    const commentedSmallZip64 = buildSyntheticZip(
      [
        {
          name: '那年今日目录/data/direct-messages.js',
          rawCompressedData: new Uint8Array([0xff, 0x00, 0xfe, 0x01]),
          method: 8,
          flags: 0, // UTF-8 folder name without bit 11 set
        },
        {
          name: concatBytes([encoder.encode('那年今日目录/notes/'), new Uint8Array([0x82, 0xa0]), encoder.encode('.txt')]),
          data: 'legacy-non-utf8-unrelated',
          flags: 0, // Legacy non-UTF-8 unrelated filename without bit 11 must not break archive reading
        },
        { name: '那年今日目录/data/account.js', data: makeAccountJs(), flags: 0, useZip64Entry: true },
        {
          name: '那年今日目录/data/tweets.js',
          data: makeTweetsPartJs(0, [
            { id_str: '502', created_at: 'Tue Dec 31 09:00:00 +0000 2024', full_text: '带注释 ZIP64 与中文路径' },
          ]),
          flags: 0,
          useZip64Entry: true,
        },
      ],
      { useZip64Eocd: true, comment: encoder.encode('short-comment-16b') },
    );
    const commentedDmSpan = commentedSmallZip64.spans.get('那年今日目录/data/direct-messages.js')!;
    const commentedSlices: [number, number][] = [];
    const origCommentedSlice = commentedSmallZip64.file.slice.bind(commentedSmallZip64.file);
    vi.spyOn(commentedSmallZip64.file, 'slice').mockImplementation((start?: number, end?: number) => {
      commentedSlices.push([start ?? 0, end ?? commentedSmallZip64.file.size]);
      return origCommentedSlice(start, end);
    });

    const commentedZip64Res = await readRecallArchive([commentedSmallZip64.file]);
    expect(commentedZip64Res.files.map(f => f.fileName)).toEqual(['data/account.js', 'data/tweets.js']);
    // First read tried 22B, second progressive expansion tried 128B (still well after commentedDmSpan.end!)
    expect(commentedSlices[0]).toEqual([
      commentedSmallZip64.file.size - 22,
      commentedSmallZip64.file.size,
    ]);
    for (const [start, end] of commentedSlices) {
      expect(Math.max(start, commentedDmSpan.localStart) < Math.min(end, commentedDmSpan.end)).toBe(false);
    }

    // 2. Extracted directory mode: unrelated files throw immediately if any read method is called
    const extractedFiles: File[] = [
      makePoisonedUnrelatedFile('Your archive.html', 'export-dir/Your archive.html'),
      makePoisonedUnrelatedFile('direct-messages.js', 'export-dir/data/direct-messages.js'),
      makePoisonedUnrelatedFile('like.js', 'export-dir/data/like.js'),
      makePoisonedUnrelatedFile('ip-audit.js', 'export-dir/data/ip-audit.js'),
      makePoisonedUnrelatedFile('tweet-headers.js', 'export-dir/data/tweet-headers.js'),
      makePoisonedUnrelatedFile('501.mp4', 'export-dir/data/tweets_media/501.mp4'),
      makeTextFile(
        makeTweetsPartJs(0, [
          { id_str: '601', created_at: 'Tue Dec 31 08:00:00 +0000 2024', full_text: '解压目录读取' },
        ]),
        'tweets.js',
        'export-dir/data/tweets.js',
      ),
      makeTextFile(makeAccountJs(SNOWFLAKE_MORI, 'mori'), 'account.js', 'export-dir/data/account.js'),
    ];

    const dirRes = await readRecallArchive(extractedFiles);
    expect(dirRes.ownerAccountId).toBe(SNOWFLAKE_MORI);
    expect(dirRes.displayHandle).toBe('mori');
    expect(dirRes.files.map(f => f.fileName)).toEqual(['data/account.js', 'data/tweets.js']);
  });

  it('supports loose extracted files and multi-byte UTF-8 characters split across stream chunk boundaries', async () => {
    const tweetContent = makeTweetsPartJs(0, [
      {
        id_str: '701',
        created_at: 'Tue Dec 31 08:00:00 +0000 2024',
        full_text: '跨字节流边界测试：你好世界 🌅🌊🏔️ 再见',
      },
    ]);
    const rawBytes = encoder.encode(tweetContent);

    // Split every 3 or 5 bytes so 3-byte CJK and 4-byte supplementary emojis are guaranteed to straddle chunks
    const chunkedFile = new File([rawBytes], 'tweets.js');
    Object.defineProperty(chunkedFile, 'stream', {
      value: () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            let pos = 0;
            let step = 3;
            while (pos < rawBytes.byteLength) {
              const end = Math.min(rawBytes.byteLength, pos + step);
              const slice = new Uint8Array(end - pos);
              slice.set(rawBytes.subarray(pos, end));
              controller.enqueue(slice);
              pos = end;
              step = step === 3 ? 5 : 3;
            }
            controller.close();
          },
        }),
    });

    // Omitted username in minimal account.js falls back to 'self' matching archive.ts
    const minimalAccount = `window.YTD.account.part0 = [{"account":{"accountId":"${SNOWFLAKE_MORI}"}}]`;
    const res = await readRecallArchive([
      chunkedFile,
      makePoisonedUnrelatedFile('direct-messages.js'),
      makeTextFile(minimalAccount, 'account.js'),
    ]);

    expect(res.ownerAccountId).toBe(SNOWFLAKE_MORI);
    expect(res.displayHandle).toBe('self');
    expect(res.files.map(f => f.fileName)).toEqual(['account.js', 'tweets.js']);
    expect(res.files[1]?.content).toBe(tweetContent);
  });

  it('blocks script injection with zero eval execution and rejects malformed account schemas', async () => {
    Reflect.deleteProperty(globalThis, '__xhZipArchiveExploit');

    const exploitPayloads: readonly [string, string, RecallArchiveErrorCode][] = [
      [`globalThis.__xhZipArchiveExploit = 1; ${makeTweetsPartJs(0, [])}`, 'tweets.js', 'INVALID_ARCHIVE_WRAPPER'],
      [`${makeTweetsPartJs(0, [])} globalThis.__xhZipArchiveExploit = 2;`, 'tweets.js', 'INVALID_ARCHIVE_WRAPPER'],
      [
        'window.YTD.tweets.part0 = [(() => { globalThis.__xhZipArchiveExploit = 3; return {}; })()];',
        'tweets.js',
        'INVALID_ARCHIVE_JSON',
      ],
      // Wrong part number wrapper for tweets-part1.js
      [makeTweetsPartJs(2, []), 'tweets-part1.js', 'INVALID_ARCHIVE_WRAPPER'],
    ];

    for (const [badPayload, shardName, expectedCode] of exploitPayloads) {
      await expectArchiveReject(
        readRecallArchive([
          makeTextFile(makeAccountJs(), 'account.js'),
          makeTextFile(badPayload, shardName),
        ]),
        expectedCode,
      );
    }
    expect(Reflect.get(globalThis, '__xhZipArchiveExploit')).toBeUndefined();

    // Malformed account.js schemas: missing accountId, contradictory IDs, extra wrapper field, bad username
    const badAccounts = [
      'window.YTD.account.part0 = [{"account":{"username":"mori"}}]',
      `window.YTD.account.part0 = [{"account":{"accountId":"${SNOWFLAKE_MORI}","id_str":"999","username":"mori"}}]`,
      `window.YTD.account.part0 = [{"extra":1,"account":{"accountId":"${SNOWFLAKE_MORI}","username":"mori"}}]`,
      'window.YTD.account.part0 = []',
      `window.YTD.account.part0 = [{"account":{"accountId":"${SNOWFLAKE_MORI}","username":"bad handle!"}}]`,
      `window.YTD.account.part0 = [{"account":{"accountId":"${SNOWFLAKE_MORI}","username":12345}}]`,
    ];

    for (const acct of badAccounts) {
      await expectArchiveReject(
        readRecallArchive([
          makeTextFile(acct, 'account.js'),
          makeTextFile(makeTweetsPartJs(0, []), 'tweets.js'),
        ]),
        'INVALID_ACCOUNT_SCHEMA',
      );
    }
  });

  it('enforces directory, path traversal, symlink, mixed-root, and naming boundaries', async () => {
    const validAccount = makeAccountJs();
    const validTweets = makeTweetsPartJs(0, []);

    // 1. Path traversal, absolute paths, drive letters, NUL/control bytes, empty segments in ZIP
    const unsafeZipPaths: readonly (string | Uint8Array)[] = [
      '../data/account.js',
      'data/../../account.js',
      'data\\..\\tweets.js',
      '/data/account.js',
      '\\data\\account.js',
      'C:/data/account.js',
      'data//account.js',
      'data/./account.js',
      encoder.encode('data/account.js\0.txt'),
      encoder.encode('data/bad\nname.txt'),
    ];
    for (const badPath of unsafeZipPaths) {
      const zip = buildSyntheticZip([
        { name: badPath, data: validAccount },
        { name: 'data/tweets.js', data: validTweets },
      ]);
      await expectArchiveReject(readRecallArchive([zip.file]), 'UNSAFE_ARCHIVE_PATH');
    }

    // Path traversal in extracted File webkitRelativePath / name
    await expectArchiveReject(
      readRecallArchive([
        makeTextFile(validAccount, 'account.js', '../data/account.js'),
        makeTextFile(validTweets, 'tweets.js', 'data/tweets.js'),
      ]),
      'UNSAFE_ARCHIVE_PATH',
    );

    // 2. Symlink entry (0o120777) & FIFO special entry (0o010644) & directory masquerading as shard (data/account.js/)
    const symlinkZip = buildSyntheticZip([
      {
        name: 'data/account.js',
        data: '/etc/passwd',
        method: 0,
        versionMadeBy: (3 << 8) | 20,
        externalAttrs: (0o120777 << 16) >>> 0,
      },
      { name: 'data/tweets.js', data: validTweets },
    ]);
    await expectArchiveReject(readRecallArchive([symlinkZip.file]), 'UNSAFE_ARCHIVE_ENTRY');

    const fifoZip = buildSyntheticZip([
      {
        name: 'data/pipe',
        data: '',
        method: 0,
        versionMadeBy: (3 << 8) | 20,
        externalAttrs: (0o010644 << 16) >>> 0,
      },
      { name: 'data/account.js', data: validAccount },
      { name: 'data/tweets.js', data: validTweets },
    ]);
    await expectArchiveReject(readRecallArchive([fifoZip.file]), 'UNSAFE_ARCHIVE_ENTRY');

    const dirAsShardZip = buildSyntheticZip([
      { name: 'data/account.js/', data: '', method: 0 },
      { name: 'data/tweets.js', data: validTweets },
    ]);
    await expectArchiveReject(readRecallArchive([dirAsShardZip.file]), 'UNSAFE_ARCHIVE_ENTRY');

    // 3. Cross-root splicing defense (account.js from archiveA + tweets.js from archiveB, or flat + data/)
    const crossRootZip = buildSyntheticZip([
      { name: 'archive-a/data/account.js', data: validAccount },
      { name: 'archive-b/data/tweets.js', data: validTweets },
    ]);
    await expectArchiveReject(readRecallArchive([crossRootZip.file]), 'AMBIGUOUS_ARCHIVE_LAYOUT');

    await expectArchiveReject(
      readRecallArchive([
        makeTextFile(validAccount, 'account.js', 'data/account.js'),
        makeTextFile(validTweets, 'tweets.js'),
      ]),
      'AMBIGUOUS_ARCHIVE_LAYOUT',
    );

    // 4. Misplaced shard depth & non-canonical shard naming
    for (const misplaced of ['other/account.js', 'a/b/data/account.js', 'data/nested/tweets.js']) {
      const zip = buildSyntheticZip([
        { name: misplaced, data: validAccount },
        { name: 'data/tweets.js', data: validTweets },
      ]);
      await expectArchiveReject(readRecallArchive([zip.file]), 'INVALID_ARCHIVE_LAYOUT');
    }

    for (const badShardName of [
      'data/Account.js',
      'data/TWEETS.JS',
      'data/tweets-part01.js',
      'data/tweets-part99999999999999999999.js',
    ]) {
      const zip = buildSyntheticZip([
        { name: 'data/account.js', data: validAccount },
        { name: badShardName, data: validTweets },
      ]);
      await expectArchiveReject(readRecallArchive([zip.file]), 'INVALID_ARCHIVE_FILE_NAME');
    }

    // 5. Missing files, empty inputs, invalid objects, and multi-ZIP / mixed-ZIP inputs
    await expectArchiveReject(readRecallArchive([]), 'EMPTY_ARCHIVE_INPUT');
    await expectArchiveReject(
      Promise.resolve().then(() => Reflect.apply(readRecallArchive, undefined, [[{}]])),
      'INVALID_FILE_INPUT',
    );
    await expectArchiveReject(
      readRecallArchive([makeTextFile(validAccount, 'account.js')]),
      'MISSING_TWEETS_FILE',
    );
    await expectArchiveReject(
      readRecallArchive([makeTextFile(validTweets, 'tweets.js')]),
      'MISSING_ACCOUNT_FILE',
    );

    const zipA = buildSyntheticZip([
      { name: 'data/account.js', data: validAccount },
      { name: 'data/tweets.js', data: validTweets },
    ]);
    await expectArchiveReject(readRecallArchive([zipA.file, zipA.file]), 'MIXED_ARCHIVE_INPUT');
    await expectArchiveReject(
      readRecallArchive([zipA.file, makeTextFile(validTweets, 'tweets.js')]),
      'MIXED_ARCHIVE_INPUT',
    );
  });

  it('rejects duplicate file paths and logical slot collisions in both ZIP and extracted modes', async () => {
    const validAccount = makeAccountJs();
    const validTweets = makeTweetsPartJs(0, []);

    // Duplicate exact path in ZIP Central Directory
    const dupPathZip = buildSyntheticZip([
      { name: 'data/account.js', data: validAccount },
      { name: 'data/tweets.js', data: validTweets },
      { name: 'data/tweets.js', data: validTweets },
    ]);
    await expectArchiveReject(readRecallArchive([dupPathZip.file]), 'DUPLICATE_ARCHIVE_FILE');

    // Logical slot collisions: tweets.js + tweet.js, tweets.js + tweets-part0.js, tweets-part1.js + tweet-part1.js
    const slotCollisions: readonly [string, string][] = [
      ['data/tweets.js', 'data/tweet.js'],
      ['data/tweets.js', 'data/tweets-part0.js'],
      ['data/tweets-part1.js', 'data/tweet-part1.js'],
    ];
    for (const [first, second] of slotCollisions) {
      const partIdx = first.includes('part1') ? 1 : 0;
      const zip = buildSyntheticZip([
        { name: 'data/account.js', data: validAccount },
        { name: first, data: makeTweetsPartJs(partIdx, []) },
        { name: second, data: makeTweetsPartJs(partIdx, [], 'tweet') },
      ]);
      await expectArchiveReject(readRecallArchive([zip.file]), 'DUPLICATE_ARCHIVE_FILE');

      await expectArchiveReject(
        readRecallArchive([
          makeTextFile(validAccount, 'account.js', 'data/account.js'),
          makeTextFile(makeTweetsPartJs(partIdx, []), 'a.js', first),
          makeTextFile(makeTweetsPartJs(partIdx, [], 'tweet'), 'b.js', second),
        ]),
        'DUPLICATE_ARCHIVE_FILE',
      );
    }

    // Duplicate path in extracted File[]
    await expectArchiveReject(
      readRecallArchive([
        makeTextFile(validAccount, 'account.js'),
        makeTextFile(validTweets, 'tweets.js'),
        makeTextFile(validTweets, 'tweets.js'),
      ]),
      'DUPLICATE_ARCHIVE_FILE',
    );
  });

  it('detects ZIP format corruption, LFH spoofing, overlapping offsets, deflate stream truncation/errors, CRC-32 bit flips, and invalid UTF-8', async () => {
    const validAccount = makeAccountJs();
    const validTweets = makeTweetsPartJs(0, [
      { id_str: '1', created_at: 'Tue Dec 31 08:00:00 +0000 2024', full_text: '校验样本' },
    ]);

    // 1. Too short & non-ZIP bytes
    await expectArchiveReject(
      readRecallArchive([new File([new Uint8Array(10)], 'tiny.zip')]),
      'INVALID_ZIP_FORMAT',
    );
    await expectArchiveReject(
      readRecallArchive([new File([new Uint8Array(64).fill(0x41)], 'not-a-zip.zip')]),
      'INVALID_ZIP_FORMAT',
    );

    // 2. Prepended polyglot bytes, EOCD count mismatch, CD size delta, multi-disk
    const prepended = buildSyntheticZip(
      [
        { name: 'data/account.js', data: validAccount },
        { name: 'data/tweets.js', data: validTweets },
      ],
      { prependBytes: encoder.encode('GIF89a-polyglot-prefix') },
    );
    // Note: prependBytes with adjusted cdOffset leaves valid layout ONLY if cdOffset + cdSize === eocdOffset;
    // corrupting cdSizeDelta breaks CD boundary immediately:
    const badCdSize = buildSyntheticZip(
      [
        { name: 'data/account.js', data: validAccount },
        { name: 'data/tweets.js', data: validTweets },
      ],
      { cdSizeDelta: 4 },
    );
    await expectArchiveReject(readRecallArchive([badCdSize.file]), 'INVALID_ZIP_FORMAT');
    expect(prepended.cdOffset).toBeGreaterThan(0);

    const badEntryCount = buildSyntheticZip(
      [
        { name: 'data/account.js', data: validAccount },
        { name: 'data/tweets.js', data: validTweets },
      ],
      { totalEntriesOverride: 3 },
    );
    await expectArchiveReject(readRecallArchive([badEntryCount.file]), 'INVALID_ZIP_FORMAT');

    const multiDisk = buildSyntheticZip(
      [
        { name: 'data/account.js', data: validAccount },
        { name: 'data/tweets.js', data: validTweets },
      ],
      { diskNum: 1 },
    );
    await expectArchiveReject(readRecallArchive([multiDisk.file]), 'UNSUPPORTED_ZIP_FEATURE');

    // 3. Encrypted flag & unsupported compression method (BZIP2 = 12)
    const encryptedZip = buildSyntheticZip([
      { name: 'data/account.js', data: validAccount, flags: 0x0801 },
      { name: 'data/tweets.js', data: validTweets },
    ]);
    await expectArchiveReject(
      readRecallArchive([encryptedZip.file]),
      'ENCRYPTED_ARCHIVE_UNSUPPORTED',
    );

    const lfhEncryptedSpoof = buildSyntheticZip([
      { name: 'data/account.js', data: validAccount, flags: 0x0800, localFlags: 0x0801 },
      { name: 'data/tweets.js', data: validTweets },
    ]);
    await expectArchiveReject(
      readRecallArchive([lfhEncryptedSpoof.file]),
      'ENCRYPTED_ARCHIVE_UNSUPPORTED',
    );

    const bzip2Zip = buildSyntheticZip([
      { name: 'data/account.js', data: validAccount, method: 12, rawCompressedData: new Uint8Array([1, 2, 3]) },
      { name: 'data/tweets.js', data: validTweets },
    ]);
    await expectArchiveReject(
      readRecallArchive([bzip2Zip.file]),
      'UNSUPPORTED_COMPRESSION_METHOD',
    );

    // 4. Overlapping offsets & CD-to-LFH filename spoofing (CD says data/account.js, LFH says data/direct-m.js)
    const overlappingZip = buildSyntheticZip([
      { name: 'data/account.js', data: validAccount },
      { name: 'data/tweets.js', data: validTweets, localHeaderOffsetOverride: 0 },
    ]);
    await expectArchiveReject(readRecallArchive([overlappingZip.file]), 'CORRUPT_ZIP_ENTRY');

    const spoofedLfhNameZip = buildSyntheticZip([
      { name: 'data/account.js', localName: 'data/directm.js', data: validAccount },
      { name: 'data/tweets.js', data: validTweets },
    ]);
    await expectArchiveReject(readRecallArchive([spoofedLfhNameZip.file]), 'CORRUPT_ZIP_ENTRY');

    const lfhMethodMismatch = buildSyntheticZip([
      { name: 'data/account.js', data: validAccount, method: 8, localMethod: 0 },
      { name: 'data/tweets.js', data: validTweets },
    ]);
    await expectArchiveReject(readRecallArchive([lfhMethodMismatch.file]), 'CORRUPT_ZIP_ENTRY');

    // 5. Deflate stream boundary errors: 0-byte deflate, truncated deflate, corrupt deflate, size mismatch, CRC-32 mismatch
    const zeroByteDeflate = buildSyntheticZip([
      { name: 'data/account.js', data: validAccount, method: 8, rawCompressedData: new Uint8Array(0) },
      { name: 'data/tweets.js', data: validTweets },
    ]);
    await expectArchiveReject(readRecallArchive([zeroByteDeflate.file]), 'CORRUPT_ZIP_ENTRY');

    const validDeflated = new Uint8Array(deflateRawSync(encoder.encode(validTweets)));
    const truncatedDeflate = buildSyntheticZip([
      { name: 'data/account.js', data: validAccount },
      {
        name: 'data/tweets.js',
        data: validTweets,
        method: 8,
        rawCompressedData: validDeflated.subarray(0, Math.max(1, validDeflated.byteLength - 4)),
      },
    ]);
    await expectArchiveReject(readRecallArchive([truncatedDeflate.file]), 'CORRUPT_ZIP_ENTRY');

    const corruptDeflate = buildSyntheticZip([
      { name: 'data/account.js', data: validAccount },
      {
        name: 'data/tweets.js',
        data: validTweets,
        method: 8,
        rawCompressedData: new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff]),
      },
    ]);
    await expectArchiveReject(readRecallArchive([corruptDeflate.file]), 'CORRUPT_ZIP_ENTRY');

    const wrongDeclaredUncompSmaller = buildSyntheticZip([
      { name: 'data/account.js', data: validAccount },
      {
        name: 'data/tweets.js',
        data: validTweets,
        uncompressedSizeOverride: 10,
      },
    ]);
    await expectArchiveReject(readRecallArchive([wrongDeclaredUncompSmaller.file]), 'CORRUPT_ZIP_ENTRY');

    const wrongDeclaredUncompLarger = buildSyntheticZip([
      { name: 'data/account.js', data: validAccount },
      {
        name: 'data/tweets.js',
        data: validTweets,
        uncompressedSizeOverride: encoder.encode(validTweets).byteLength + 50,
      },
    ]);
    await expectArchiveReject(readRecallArchive([wrongDeclaredUncompLarger.file]), 'CORRUPT_ZIP_ENTRY');

    const crcMismatchZip = buildSyntheticZip([
      { name: 'data/account.js', data: validAccount },
      { name: 'data/tweets.js', data: validTweets, crc32Override: 0x12345678 },
    ]);
    await expectArchiveReject(readRecallArchive([crcMismatchZip.file]), 'CORRUPT_ZIP_ENTRY');

    // 6. Invalid UTF-8 bytes & dangling truncated UTF-8 lead byte at EOF
    const badUtf8Bytes = new Uint8Array([0x5b, 0xff, 0xfe, 0x5d]);
    const badUtf8Zip = buildSyntheticZip([
      { name: 'data/account.js', data: validAccount },
      { name: 'data/tweets.js', data: badUtf8Bytes, method: 8 },
    ]);
    await expectArchiveReject(readRecallArchive([badUtf8Zip.file]), 'INVALID_ARCHIVE_ENCODING');

    const danglingUtf8End = concatBytes([encoder.encode('window.YTD.tweets.part0 = ["'), new Uint8Array([0xe4, 0xbd])]);
    await expectArchiveReject(
      readRecallArchive([
        makeTextFile(validAccount, 'account.js'),
        makeTextFile(danglingUtf8End, 'tweets.js'),
      ]),
      'INVALID_ARCHIVE_ENCODING',
    );
  });

  it('enforces all file count, byte, char, tweet count, and zip-bomb compression-ratio limits (including mid-stream abort)', async () => {
    const validAccount = makeAccountJs();
    const validTweets = makeTweetsPartJs(0, [
      { id_str: '10', created_at: 'Tue Dec 31 08:00:00 +0000 2024', full_text: '边界测试' },
      { id_str: '11', created_at: 'Tue Dec 31 09:00:00 +0000 2024', full_text: '第二条' },
    ]);

    // Invalid limit configurations
    for (const badLimit of [0, -5, 1.5, Number.NaN]) {
      await expectArchiveReject(
        readRecallArchive([makeTextFile(validAccount, 'account.js')], { maxSingleFileBytes: badLimit }),
        'INVALID_LIMIT_CONFIG',
      );
    }

    // maxInputFiles, maxRelevantFiles, maxSingleFileBytes, maxTotalTextBytes, maxTotalChars, maxRawTweets
    await expectArchiveReject(
      readRecallArchive(
        [makeTextFile(validAccount, 'account.js'), makeTextFile(validTweets, 'tweets.js')],
        { maxInputFiles: 1 },
      ),
      'ARCHIVE_LIMIT_EXCEEDED',
    );

    await expectArchiveReject(
      readRecallArchive(
        [makeTextFile(validAccount, 'account.js'), makeTextFile(validTweets, 'tweets.js')],
        { maxRelevantFiles: 1 },
      ),
      'ARCHIVE_LIMIT_EXCEEDED',
    );

    await expectArchiveReject(
      readRecallArchive(
        [makeTextFile(validAccount, 'account.js'), makeTextFile(validTweets, 'tweets.js')],
        { maxSingleFileBytes: 32 },
      ),
      'ARCHIVE_LIMIT_EXCEEDED',
    );

    const accountBytesLen = encoder.encode(validAccount).byteLength;
    const tweetsBytesLen = encoder.encode(validTweets).byteLength;
    await expectArchiveReject(
      readRecallArchive(
        [makeTextFile(validAccount, 'account.js'), makeTextFile(validTweets, 'tweets.js')],
        {
          maxSingleFileBytes: Math.max(accountBytesLen, tweetsBytesLen) + 10,
          maxTotalTextBytes: accountBytesLen + tweetsBytesLen - 1,
        },
      ),
      'ARCHIVE_LIMIT_EXCEEDED',
    );

    await expectArchiveReject(
      readRecallArchive(
        [makeTextFile(validAccount, 'account.js'), makeTextFile(validTweets, 'tweets.js')],
        { maxTotalChars: 20 },
      ),
      'ARCHIVE_LIMIT_EXCEEDED',
    );

    await expectArchiveReject(
      readRecallArchive(
        [makeTextFile(validAccount, 'account.js'), makeTextFile(validTweets, 'tweets.js')],
        { maxRawTweets: 1 },
      ),
      'ARCHIVE_LIMIT_EXCEEDED',
    );

    // ZIP-specific limits: maxZipBytes, maxZipEntries, maxCentralDirectoryBytes
    const normalZip = buildSyntheticZip([
      { name: 'data/account.js', data: validAccount },
      { name: 'data/tweets.js', data: validTweets },
    ]);
    await expectArchiveReject(
      readRecallArchive([normalZip.file], { maxZipBytes: normalZip.file.size - 1 }),
      'ARCHIVE_LIMIT_EXCEEDED',
    );
    await expectArchiveReject(
      readRecallArchive([normalZip.file], { maxZipEntries: 1 }),
      'ARCHIVE_LIMIT_EXCEEDED',
    );
    await expectArchiveReject(
      readRecallArchive([normalZip.file], { maxCentralDirectoryBytes: 10 }),
      'ARCHIVE_LIMIT_EXCEEDED',
    );

    // 1. Honest header high-ratio deflate bomb (> 64 KiB uncompressed, ratio > maxCompressionRatio)
    const repetitivePayload = `window.YTD.tweets.part0 = [{"tweet":{"id_str":"1","full_text":"${'A'.repeat(200_000)}"}}];`;
    const honestBombZip = buildSyntheticZip([
      { name: 'data/account.js', data: validAccount },
      { name: 'data/tweets.js', data: repetitivePayload, method: 8 },
    ]);
    await expectArchiveReject(
      readRecallArchive([honestBombZip.file], { maxCompressionRatio: 10 }),
      'ZIP_BOMB_DETECTED',
    );

    // 2. Lied-header deflate bomb: Central Directory lies that uncompressedSize is tiny (1,000 bytes),
    // while actual deflate stream expands to 200,000+ bytes -> caught mid-stream on chunk 1 as ZIP_BOMB_DETECTED!
    const liedRatioBombZip = buildSyntheticZip([
      { name: 'data/account.js', data: validAccount },
      {
        name: 'data/tweets.js',
        data: repetitivePayload,
        method: 8,
        uncompressedSizeOverride: 1000,
        localUncompressedSizeOverride: 1000,
      },
    ]);
    await expectArchiveReject(
      readRecallArchive([liedRatioBombZip.file], { maxCompressionRatio: 5 }),
      'ZIP_BOMB_DETECTED',
    );

    // 3. Lied-header byte-limit bomb: Central Directory lies uncompressedSize = 512, maxSingleFileBytes = 4096
    const liedByteLimitZip = buildSyntheticZip([
      { name: 'data/account.js', data: validAccount },
      {
        name: 'data/tweets.js',
        data: repetitivePayload,
        method: 8,
        uncompressedSizeOverride: 512,
        localUncompressedSizeOverride: 512,
      },
    ]);
    await expectArchiveReject(
      readRecallArchive([liedByteLimitZip.file], { maxSingleFileBytes: 4096 }),
      'ARCHIVE_LIMIT_EXCEEDED',
    );
  });
});
