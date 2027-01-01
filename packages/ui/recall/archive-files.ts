import {
  DEFAULT_ARCHIVE_MAX_FILES,
  DEFAULT_ARCHIVE_MAX_RAW_TWEETS,
  DEFAULT_ARCHIVE_MAX_TOTAL_CHARS,
  unwrapOfficialArchiveJsonArray,
} from '@xh/domain/timeline';

export const DEFAULT_MAX_ARCHIVE_INPUT_FILES = 10_000;
export const DEFAULT_MAX_ARCHIVE_ZIP_BYTES = 64 * 1024 * 1024 * 1024;
export const DEFAULT_MAX_ARCHIVE_CENTRAL_DIR_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_ARCHIVE_ZIP_ENTRIES = 50_000;
export const DEFAULT_MAX_ARCHIVE_RELEVANT_FILES = DEFAULT_ARCHIVE_MAX_FILES;
export const DEFAULT_MAX_ARCHIVE_SINGLE_FILE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_ARCHIVE_TOTAL_TEXT_BYTES = 256 * 1024 * 1024;
export const DEFAULT_MAX_ARCHIVE_TOTAL_CHARS = DEFAULT_ARCHIVE_MAX_TOTAL_CHARS;
export const DEFAULT_MAX_ARCHIVE_RAW_TWEETS = DEFAULT_ARCHIVE_MAX_RAW_TWEETS;
export const DEFAULT_MAX_ARCHIVE_COMPRESSION_RATIO = 100;

const ZIP_LOCAL_FILE_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;
const ZIP64_EXTRA_HEADER_ID = 0x0001;

const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;

const ZIP_MAX_COMMENT_BYTES = 0xffff;
const ZIP_EOCD_MIN_BYTES = 22;
const ZIP64_LOCATOR_BYTES = 20;
const ZIP64_EOCD_FIXED_BYTES = 56;
const ZIP_CENTRAL_HEADER_FIXED_BYTES = 46;
const ZIP_LOCAL_HEADER_FIXED_BYTES = 30;
const ZIP_RATIO_MIN_UNCOMPRESSED_BYTES = 65_536;
const ZIP_EOCD_PROGRESSIVE_WINDOWS = [
  ZIP_EOCD_MIN_BYTES,
  128,
  512,
  2048,
  8192,
  ZIP_MAX_COMMENT_BYTES + ZIP_EOCD_MIN_BYTES,
] as const;

const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;

const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const HANDLE_PATTERN = /^@?([A-Za-z0-9_]{1,15})$/;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;
const PART_FILE_CANDIDATE_PATTERN = /^(tweets|tweet)-part(\d+)\.js$/i;
const CANONICAL_PART_FILE_PATTERN = /^(tweets|tweet)-part(0|[1-9]\d*)\.js$/;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let crc = i;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
    table[i] = crc >>> 0;
  }
  return table;
})();

export type RecallArchiveErrorCode =
  | 'EMPTY_ARCHIVE_INPUT'
  | 'INVALID_FILE_INPUT'
  | 'INVALID_LIMIT_CONFIG'
  | 'MIXED_ARCHIVE_INPUT'
  | 'UNSAFE_ARCHIVE_PATH'
  | 'UNSAFE_ARCHIVE_ENTRY'
  | 'AMBIGUOUS_ARCHIVE_LAYOUT'
  | 'INVALID_ARCHIVE_LAYOUT'
  | 'INVALID_ARCHIVE_FILE_NAME'
  | 'DUPLICATE_ARCHIVE_FILE'
  | 'ARCHIVE_LIMIT_EXCEEDED'
  | 'ZIP_BOMB_DETECTED'
  | 'INVALID_ZIP_FORMAT'
  | 'CORRUPT_ZIP_ENTRY'
  | 'ENCRYPTED_ARCHIVE_UNSUPPORTED'
  | 'UNSUPPORTED_ZIP_FEATURE'
  | 'UNSUPPORTED_COMPRESSION_METHOD'
  | 'INVALID_ARCHIVE_ENCODING'
  | 'MISSING_ACCOUNT_FILE'
  | 'MISSING_TWEETS_FILE'
  | 'INVALID_ARCHIVE_WRAPPER'
  | 'INVALID_ARCHIVE_JSON'
  | 'INVALID_ACCOUNT_SCHEMA';

export class RecallArchiveError extends Error {
  readonly code: RecallArchiveErrorCode;
  readonly fileName?: string;

  constructor(code: RecallArchiveErrorCode, message: string, fileName?: string) {
    super(message);
    this.name = 'RecallArchiveError';
    this.code = code;
    if (fileName !== undefined) {
      this.fileName = fileName;
    }
  }
}

export interface RecallArchiveTextFile {
  fileName: string;
  content: string;
}

export interface RecallArchiveReadResult {
  ownerAccountId: string;
  displayHandle: string;
  files: RecallArchiveTextFile[];
}

export interface ReadRecallArchiveLimits {
  readonly maxInputFiles?: number;
  readonly maxZipBytes?: number;
  readonly maxCentralDirectoryBytes?: number;
  readonly maxZipEntries?: number;
  readonly maxRelevantFiles?: number;
  readonly maxSingleFileBytes?: number;
  readonly maxTotalTextBytes?: number;
  readonly maxTotalChars?: number;
  readonly maxRawTweets?: number;
  readonly maxCompressionRatio?: number;
}

interface ResolvedArchiveLimits {
  readonly maxInputFiles: number;
  readonly maxZipBytes: number;
  readonly maxCentralDirectoryBytes: number;
  readonly maxZipEntries: number;
  readonly maxRelevantFiles: number;
  readonly maxSingleFileBytes: number;
  readonly maxTotalTextBytes: number;
  readonly maxTotalChars: number;
  readonly maxRawTweets: number;
  readonly maxCompressionRatio: number;
}

interface ArchiveShardMatch {
  readonly kind: 'account' | 'tweets';
  readonly slotKey: string;
  readonly partIndex: number;
  readonly scopeKey: string;
  readonly canonicalFileName: string;
}

interface ZipCentralEntry {
  readonly rawNameBytes: Uint8Array<ArrayBuffer>;
  readonly normalizedPath: string;
  readonly isDirectory: boolean;
  readonly flags: number;
  readonly compressionMethod: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
  readonly nextBoundaryOffset: number;
}

interface MatchedZipShard {
  readonly shard: ArchiveShardMatch;
  readonly entry: ZipCentralEntry;
}

interface MatchedExtractedShard {
  readonly shard: ArchiveShardMatch;
  readonly file: File;
}

function resolvePositiveSafeInt(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new RecallArchiveError('INVALID_LIMIT_CONFIG', `档案读取安全上限参数 ${name} 无效`);
  }
  return value;
}

function resolveLimits(limits?: ReadRecallArchiveLimits): ResolvedArchiveLimits {
  if (limits !== undefined && (typeof limits !== 'object' || limits === null)) {
    throw new RecallArchiveError('INVALID_LIMIT_CONFIG', '档案读取上限配置必须为对象');
  }
  return {
    maxInputFiles: resolvePositiveSafeInt(
      limits?.maxInputFiles,
      DEFAULT_MAX_ARCHIVE_INPUT_FILES,
      'maxInputFiles',
    ),
    maxZipBytes: resolvePositiveSafeInt(limits?.maxZipBytes, DEFAULT_MAX_ARCHIVE_ZIP_BYTES, 'maxZipBytes'),
    maxCentralDirectoryBytes: resolvePositiveSafeInt(
      limits?.maxCentralDirectoryBytes,
      DEFAULT_MAX_ARCHIVE_CENTRAL_DIR_BYTES,
      'maxCentralDirectoryBytes',
    ),
    maxZipEntries: resolvePositiveSafeInt(
      limits?.maxZipEntries,
      DEFAULT_MAX_ARCHIVE_ZIP_ENTRIES,
      'maxZipEntries',
    ),
    maxRelevantFiles: resolvePositiveSafeInt(
      limits?.maxRelevantFiles,
      DEFAULT_MAX_ARCHIVE_RELEVANT_FILES,
      'maxRelevantFiles',
    ),
    maxSingleFileBytes: resolvePositiveSafeInt(
      limits?.maxSingleFileBytes,
      DEFAULT_MAX_ARCHIVE_SINGLE_FILE_BYTES,
      'maxSingleFileBytes',
    ),
    maxTotalTextBytes: resolvePositiveSafeInt(
      limits?.maxTotalTextBytes,
      DEFAULT_MAX_ARCHIVE_TOTAL_TEXT_BYTES,
      'maxTotalTextBytes',
    ),
    maxTotalChars: resolvePositiveSafeInt(
      limits?.maxTotalChars,
      DEFAULT_MAX_ARCHIVE_TOTAL_CHARS,
      'maxTotalChars',
    ),
    maxRawTweets: resolvePositiveSafeInt(
      limits?.maxRawTweets,
      DEFAULT_MAX_ARCHIVE_RAW_TWEETS,
      'maxRawTweets',
    ),
    maxCompressionRatio: resolvePositiveSafeInt(
      limits?.maxCompressionRatio,
      DEFAULT_MAX_ARCHIVE_COMPRESSION_RATIO,
      'maxCompressionRatio',
    ),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidBlobFile(value: unknown): value is File {
  if (!(value instanceof Blob)) return false;
  if (!('name' in value) || typeof value.name !== 'string' || value.name.length === 0) return false;
  return typeof value.size === 'number' && Number.isFinite(value.size) && value.size >= 0;
}

function getInputFilePath(file: File): string {
  if ('webkitRelativePath' in file && typeof file.webkitRelativePath === 'string') {
    if (file.webkitRelativePath.trim().length > 0) {
      return file.webkitRelativePath;
    }
  }
  return file.name;
}

function isZipFileCandidate(file: File): boolean {
  const lowerName = file.name.trim().toLowerCase();
  if (lowerName.endsWith('.zip')) return true;
  const lowerType = typeof file.type === 'string' ? file.type.trim().toLowerCase() : '';
  return lowerType === 'application/zip' || lowerType === 'application/x-zip-compressed';
}

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasAsciiControlBytes(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i]!;
    if (byte <= 0x1f || byte === 0x7f) return true;
  }
  return false;
}

/**
 * Validates and normalizes an archive entry or browser relative path, rejecting any
 * NUL/control characters, drive letters, absolute roots, empty segments, or `.` / `..` traversal.
 */
function normalizeSafeArchivePath(
  rawPath: string,
  allowTrailingSlash: boolean,
): { readonly normalizedPath: string; readonly segments: readonly string[]; readonly isDirectory: boolean } {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || hasControlCharacters(rawPath)) {
    throw new RecallArchiveError('UNSAFE_ARCHIVE_PATH', '档案路径包含非法控制字符或为空', rawPath);
  }

  const slashNormalized = rawPath.replace(/\\/g, '/');
  if (slashNormalized.startsWith('/') || WINDOWS_DRIVE_PATTERN.test(slashNormalized)) {
    throw new RecallArchiveError('UNSAFE_ARCHIVE_PATH', '禁止绝对路径或盘符路径的档案条目', rawPath);
  }

  const withoutLeadingDot = slashNormalized.startsWith('./')
    ? slashNormalized.slice(2)
    : slashNormalized;

  const isDirectory = allowTrailingSlash && withoutLeadingDot.endsWith('/');
  const trimmed = isDirectory ? withoutLeadingDot.slice(0, -1) : withoutLeadingDot;
  if (!trimmed || trimmed.endsWith('/')) {
    throw new RecallArchiveError('UNSAFE_ARCHIVE_PATH', '档案路径结构非法或存在空目录段', rawPath);
  }

  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || WINDOWS_DRIVE_PATTERN.test(seg)) {
      throw new RecallArchiveError('UNSAFE_ARCHIVE_PATH', '检测到目录穿越或非法路径段，拒绝读取档案', rawPath);
    }
  }

  return {
    normalizedPath: segments.join('/'),
    segments,
    isDirectory,
  };
}

function isIgnoredMetadataSegments(segments: readonly string[]): boolean {
  if (segments[0] === '__MACOSX') return true;
  const base = segments[segments.length - 1]!;
  return base === '.DS_Store' || base === 'Thumbs.db' || base.startsWith('._');
}

function classifyShardBaseName(
  baseName: string,
  fullPath: string,
): { readonly kind: 'account' | 'tweets'; readonly slotKey: string; readonly partIndex: number } | null {
  const lower = baseName.toLowerCase();

  if (lower === 'account.js') {
    if (baseName !== 'account.js') {
      throw new RecallArchiveError(
        'INVALID_ARCHIVE_FILE_NAME',
        '官方档案分片文件名必须为标准小写 account.js',
        fullPath,
      );
    }
    return { kind: 'account', slotKey: 'account', partIndex: 0 };
  }

  if (lower === 'tweets.js' || lower === 'tweet.js') {
    if (baseName !== 'tweets.js' && baseName !== 'tweet.js') {
      throw new RecallArchiveError(
        'INVALID_ARCHIVE_FILE_NAME',
        '官方档案分片文件名必须为标准小写 tweets.js 或 tweet.js',
        fullPath,
      );
    }
    return { kind: 'tweets', slotKey: 'tweets:0', partIndex: 0 };
  }

  const candidateMatch = PART_FILE_CANDIDATE_PATTERN.exec(baseName);
  if (candidateMatch) {
    const canonicalMatch = CANONICAL_PART_FILE_PATTERN.exec(baseName);
    if (!canonicalMatch) {
      throw new RecallArchiveError(
        'INVALID_ARCHIVE_FILE_NAME',
        '官方档案推文分片编号格式非法（禁止前导零或大写扩展名）',
        fullPath,
      );
    }
    const partIndex = Number(canonicalMatch[2]);
    if (!Number.isSafeInteger(partIndex)) {
      throw new RecallArchiveError(
        'INVALID_ARCHIVE_FILE_NAME',
        '官方档案推文分片编号超出安全整数范围',
        fullPath,
      );
    }
    return { kind: 'tweets', slotKey: `tweets:${partIndex}`, partIndex };
  }

  return null;
}

/**
 * Matches ONLY official X archive `account.js` and `tweets*.js` / `tweet*.js` shards,
 * ignoring DMs (`direct-messages*.js`), likes, IP logs, media, and HTML assets without reading them.
 */
function matchArchiveShardPath(
  segments: readonly string[],
  isDirectory: boolean,
  fullPath: string,
): ArchiveShardMatch | null {
  if (isIgnoredMetadataSegments(segments)) return null;

  const baseName = segments[segments.length - 1]!;
  const shardBase = classifyShardBaseName(baseName, fullPath);
  if (!shardBase) return null;

  if (isDirectory) {
    throw new RecallArchiveError(
      'UNSAFE_ARCHIVE_ENTRY',
      '档案分片路径不能为目录条目',
      fullPath,
    );
  }

  if (segments.length === 1) {
    return {
      ...shardBase,
      scopeKey: 'flat:',
      canonicalFileName: baseName,
    };
  }

  if (segments.length === 2 && segments[0] === 'data') {
    return {
      ...shardBase,
      scopeKey: 'data:',
      canonicalFileName: `data/${baseName}`,
    };
  }

  if (segments.length === 3 && segments[1] === 'data') {
    return {
      ...shardBase,
      scopeKey: `root:${segments[0]!}/data:`,
      canonicalFileName: `data/${baseName}`,
    };
  }

  throw new RecallArchiveError(
    'INVALID_ARCHIVE_LAYOUT',
    '检测到位于非标准目录层级的官方档案分片文件，拒绝读取',
    fullPath,
  );
}

function updateCrc32(crc: number, chunk: Uint8Array): number {
  let c = crc >>> 0;
  for (let i = 0; i < chunk.length; i += 1) {
    c = CRC32_TABLE[(c ^ chunk[i]!) & 0xff]! ^ (c >>> 8);
  }
  return c >>> 0;
}

async function readBlobSliceBytes(blob: Blob, expectedLength: number, contextPath?: string): Promise<Uint8Array<ArrayBuffer>> {
  const buffer = await blob.arrayBuffer();
  if (buffer.byteLength !== expectedLength) {
    throw new RecallArchiveError(
      'INVALID_ZIP_FORMAT',
      '档案切片字节长度与预期不一致，文件可能被截断',
      contextPath,
    );
  }
  return new Uint8Array(buffer);
}

function readSafeUint64LE(view: DataView, byteOffset: number, context: string): number {
  const low = view.getUint32(byteOffset, true);
  const high = view.getUint32(byteOffset + 4, true);
  if (high > 0x001f_ffff) {
    throw new RecallArchiveError('ARCHIVE_LIMIT_EXCEEDED', `${context} 超出安全整数上限`);
  }
  return high * 0x1_0000_0000 + low;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function parseZip64ExtraFields(
  extraBytes: Uint8Array,
  needUncompressed: boolean,
  needCompressed: boolean,
  needOffset: boolean,
  needDisk: boolean,
  entryLabel: string,
): {
  readonly uncompressedSize?: number;
  readonly compressedSize?: number;
  readonly localHeaderOffset?: number;
  readonly diskStart?: number;
} {
  const view = new DataView(extraBytes.buffer, extraBytes.byteOffset, extraBytes.byteLength);
  let pos = 0;
  let z64BlockOffset = -1;
  let z64BlockSize = -1;

  while (pos < extraBytes.byteLength) {
    if (pos + 4 > extraBytes.byteLength) {
      throw new RecallArchiveError('INVALID_ZIP_FORMAT', 'ZIP Extra 扩展字段头已截断', entryLabel);
    }
    const headerId = view.getUint16(pos, true);
    const dataSize = view.getUint16(pos + 2, true);
    const blockEnd = pos + 4 + dataSize;
    if (blockEnd > extraBytes.byteLength) {
      throw new RecallArchiveError('INVALID_ZIP_FORMAT', 'ZIP Extra 扩展字段长度越界', entryLabel);
    }
    if (headerId === ZIP64_EXTRA_HEADER_ID && z64BlockOffset === -1) {
      z64BlockOffset = pos + 4;
      z64BlockSize = dataSize;
    }
    pos = blockEnd;
  }

  if (!needUncompressed && !needCompressed && !needOffset && !needDisk) {
    return {};
  }

  if (z64BlockOffset === -1) {
    throw new RecallArchiveError('INVALID_ZIP_FORMAT', 'ZIP64 条目缺少 0x0001 扩展长度字段', entryLabel);
  }

  const requiredBytes =
    (needUncompressed ? 8 : 0) +
    (needCompressed ? 8 : 0) +
    (needOffset ? 8 : 0) +
    (needDisk ? 4 : 0);
  if (z64BlockSize < requiredBytes) {
    throw new RecallArchiveError('INVALID_ZIP_FORMAT', 'ZIP64 扩展长度字段字节不足', entryLabel);
  }

  let cursor = z64BlockOffset;
  let uncompressedSize: number | undefined;
  let compressedSize: number | undefined;
  let localHeaderOffset: number | undefined;
  let diskStart: number | undefined;

  if (needUncompressed) {
    uncompressedSize = readSafeUint64LE(view, cursor, 'ZIP64 未压缩体积');
    cursor += 8;
  }
  if (needCompressed) {
    compressedSize = readSafeUint64LE(view, cursor, 'ZIP64 压缩后体积');
    cursor += 8;
  }
  if (needOffset) {
    localHeaderOffset = readSafeUint64LE(view, cursor, 'ZIP64 本地头偏移');
    cursor += 8;
  }
  if (needDisk) {
    diskStart = view.getUint32(cursor, true);
  }

  return {
    ...(uncompressedSize !== undefined ? { uncompressedSize } : {}),
    ...(compressedSize !== undefined ? { compressedSize } : {}),
    ...(localHeaderOffset !== undefined ? { localHeaderOffset } : {}),
    ...(diskStart !== undefined ? { diskStart } : {}),
  };
}

function assertSafeZipExternalAttributes(
  versionMadeBy: number,
  externalAttrs: number,
  entryPath: string,
): { readonly isAttrDirectory: boolean } {
  const hostSystem = (versionMadeBy >>> 8) & 0xff;
  const isDosDirectory = (externalAttrs & 0x10) !== 0;

  // Unix (3) & macOS Darwin (19) encode POSIX st_mode in the upper 16 bits.
  if (hostSystem === 3 || hostSystem === 19) {
    const unixMode = (externalAttrs >>> 16) & 0xffff;
    const fileType = unixMode & 0o170000;
    if (fileType === 0o120000) {
      throw new RecallArchiveError(
        'UNSAFE_ARCHIVE_ENTRY',
        '禁止读取包含符号链接（symlink）的 ZIP 档案条目',
        entryPath,
      );
    }
    if (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000) {
      throw new RecallArchiveError(
        'UNSAFE_ARCHIVE_ENTRY',
        '检测到非常规设备或特殊文件类型的 ZIP 条目，拒绝读取',
        entryPath,
      );
    }
    return { isAttrDirectory: isDosDirectory || fileType === 0o040000 };
  }

  return { isAttrDirectory: isDosDirectory };
}

async function parseZipCentralDirectory(
  zipFile: File,
  limits: ResolvedArchiveLimits,
): Promise<{ readonly cdOffset: number; readonly matchedShards: readonly MatchedZipShard[] }> {
  if (zipFile.size > limits.maxZipBytes) {
    throw new RecallArchiveError(
      'ARCHIVE_LIMIT_EXCEEDED',
      'ZIP 档案总字节数超出允许的安全上限',
      zipFile.name,
    );
  }
  if (zipFile.size < ZIP_EOCD_MIN_BYTES) {
    throw new RecallArchiveError('INVALID_ZIP_FORMAT', '无效或已截断的 ZIP 档案文件', zipFile.name);
  }

  // Locate EOCD starting from the shortest 22-byte tail record, expanding only if a file comment exists.
  let tailStart = 0;
  let tailBytes: Uint8Array<ArrayBuffer> | null = null;
  let tailView: DataView | null = null;
  let eocdRelPos = -1;
  let previousWindowLen = 0;

  for (const candidateWindow of ZIP_EOCD_PROGRESSIVE_WINDOWS) {
    const windowLen = Math.min(zipFile.size, candidateWindow);
    if (windowLen === previousWindowLen) break;
    previousWindowLen = windowLen;

    tailStart = zipFile.size - windowLen;
    tailBytes = await readBlobSliceBytes(
      zipFile.slice(tailStart, zipFile.size),
      windowLen,
      zipFile.name,
    );
    tailView = new DataView(tailBytes.buffer, tailBytes.byteOffset, tailBytes.byteLength);

    const minEocdScanPos = Math.max(
      0,
      tailBytes.byteLength - (ZIP_MAX_COMMENT_BYTES + ZIP_EOCD_MIN_BYTES),
    );
    for (let pos = tailBytes.byteLength - ZIP_EOCD_MIN_BYTES; pos >= minEocdScanPos; pos -= 1) {
      if (tailView.getUint32(pos, true) === ZIP_EOCD_SIG) {
        const commentLength = tailView.getUint16(pos + 20, true);
        if (pos + ZIP_EOCD_MIN_BYTES + commentLength === tailBytes.byteLength) {
          eocdRelPos = pos;
          break;
        }
      }
    }
    if (eocdRelPos !== -1) break;
    if (windowLen === zipFile.size) break;
  }

  if (eocdRelPos === -1 || tailBytes === null || tailView === null) {
    throw new RecallArchiveError(
      'INVALID_ZIP_FORMAT',
      '未找到有效的 ZIP 中央目录结束记录（EOCD），文件非标准 ZIP 或已损坏',
      zipFile.name,
    );
  }

  const diskNum16 = tailView.getUint16(eocdRelPos + 4, true);
  const cdDiskNum16 = tailView.getUint16(eocdRelPos + 6, true);
  const entriesOnDisk16 = tailView.getUint16(eocdRelPos + 8, true);
  const totalEntries16 = tailView.getUint16(eocdRelPos + 10, true);
  const cdSize32 = tailView.getUint32(eocdRelPos + 12, true);
  const cdOffset32 = tailView.getUint32(eocdRelPos + 16, true);

  const eocdAbsOffset = tailStart + eocdRelPos;
  const hasZip64Sentinel =
    diskNum16 === UINT16_MAX ||
    cdDiskNum16 === UINT16_MAX ||
    entriesOnDisk16 === UINT16_MAX ||
    totalEntries16 === UINT16_MAX ||
    cdSize32 === UINT32_MAX ||
    cdOffset32 === UINT32_MAX;

  const mayHaveZip64Locator =
    eocdAbsOffset >= ZIP64_LOCATOR_BYTES &&
    (hasZip64Sentinel || cdOffset32 + cdSize32 !== eocdAbsOffset);

  let locView: DataView | null = null;
  if (mayHaveZip64Locator) {
    if (eocdRelPos >= ZIP64_LOCATOR_BYTES) {
      const candidateLocView = new DataView(
        tailBytes.buffer,
        tailBytes.byteOffset + eocdRelPos - ZIP64_LOCATOR_BYTES,
        ZIP64_LOCATOR_BYTES,
      );
      if (candidateLocView.getUint32(0, true) === ZIP64_EOCD_LOCATOR_SIG) {
        locView = candidateLocView;
      }
    } else {
      const locStart = eocdAbsOffset - ZIP64_LOCATOR_BYTES;
      const locBytes = await readBlobSliceBytes(
        zipFile.slice(locStart, eocdAbsOffset),
        ZIP64_LOCATOR_BYTES,
        zipFile.name,
      );
      const candidateLocView = new DataView(locBytes.buffer, locBytes.byteOffset, locBytes.byteLength);
      if (candidateLocView.getUint32(0, true) === ZIP64_EOCD_LOCATOR_SIG) {
        locView = candidateLocView;
      }
    }
  }

  if (hasZip64Sentinel && locView === null) {
    throw new RecallArchiveError(
      'INVALID_ZIP_FORMAT',
      'ZIP64 档案缺少有效的 EOCD Locator 记录',
      zipFile.name,
    );
  }

  let totalEntries = totalEntries16;
  let entriesOnDisk = entriesOnDisk16;
  let cdSize = cdSize32;
  let cdOffset = cdOffset32;
  let cdEndCeiling = eocdAbsOffset;

  if (locView !== null) {
    const z64CdDisk = locView.getUint32(4, true);
    const z64EocdOffset = readSafeUint64LE(locView, 8, 'ZIP64 EOCD 偏移');
    const totalDisks = locView.getUint32(16, true);
    const locatorAbsOffset = eocdAbsOffset - ZIP64_LOCATOR_BYTES;

    if (z64CdDisk !== 0 || (totalDisks !== 0 && totalDisks !== 1)) {
      throw new RecallArchiveError('UNSUPPORTED_ZIP_FEATURE', '不支持分卷多盘 ZIP 压缩包', zipFile.name);
    }
    if (z64EocdOffset < 0 || z64EocdOffset + ZIP64_EOCD_FIXED_BYTES > locatorAbsOffset) {
      throw new RecallArchiveError('INVALID_ZIP_FORMAT', 'ZIP64 EOCD 偏移越界或已损坏', zipFile.name);
    }

    const z64Bytes = await readBlobSliceBytes(
      zipFile.slice(z64EocdOffset, z64EocdOffset + ZIP64_EOCD_FIXED_BYTES),
      ZIP64_EOCD_FIXED_BYTES,
      zipFile.name,
    );
    const z64View = new DataView(z64Bytes.buffer, z64Bytes.byteOffset, z64Bytes.byteLength);
    if (z64View.getUint32(0, true) !== ZIP64_EOCD_SIG) {
      throw new RecallArchiveError('INVALID_ZIP_FORMAT', 'ZIP64 EOCD 签名无效', zipFile.name);
    }
    const z64RemainingSize = readSafeUint64LE(z64View, 4, 'ZIP64 EOCD 记录长度');
    if (z64RemainingSize < 44 || z64EocdOffset + 12 + z64RemainingSize !== locatorAbsOffset) {
      throw new RecallArchiveError('INVALID_ZIP_FORMAT', 'ZIP64 EOCD 记录长度与 Locator 不匹配', zipFile.name);
    }
    const z64DiskNum = z64View.getUint32(16, true);
    const z64CdDiskNum = z64View.getUint32(20, true);
    if (z64DiskNum !== 0 || z64CdDiskNum !== 0) {
      throw new RecallArchiveError('UNSUPPORTED_ZIP_FEATURE', '不支持分卷多盘 ZIP 压缩包', zipFile.name);
    }

    entriesOnDisk = readSafeUint64LE(z64View, 24, 'ZIP64 分卷条目数');
    totalEntries = readSafeUint64LE(z64View, 32, 'ZIP64 总条目数');
    cdSize = readSafeUint64LE(z64View, 40, 'ZIP64 中央目录大小');
    cdOffset = readSafeUint64LE(z64View, 48, 'ZIP64 中央目录偏移');
    cdEndCeiling = z64EocdOffset;
  } else if (diskNum16 !== 0 || cdDiskNum16 !== 0) {
    throw new RecallArchiveError('UNSUPPORTED_ZIP_FEATURE', '不支持分卷多盘 ZIP 压缩包', zipFile.name);
  }

  if (entriesOnDisk !== totalEntries) {
    throw new RecallArchiveError('UNSUPPORTED_ZIP_FEATURE', 'ZIP 分卷条目计数不一致', zipFile.name);
  }
  if (totalEntries > limits.maxZipEntries) {
    throw new RecallArchiveError(
      'ARCHIVE_LIMIT_EXCEEDED',
      'ZIP 档案目录条目总数超出允许的安全上限',
      zipFile.name,
    );
  }
  if (cdSize > limits.maxCentralDirectoryBytes) {
    throw new RecallArchiveError(
      'ARCHIVE_LIMIT_EXCEEDED',
      'ZIP 中央目录体积超出允许的安全上限',
      zipFile.name,
    );
  }
  if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize !== cdEndCeiling) {
    throw new RecallArchiveError(
      'INVALID_ZIP_FORMAT',
      'ZIP 中央目录偏移或长度与文件边界不一致（拒绝前置拼接或截断包）',
      zipFile.name,
    );
  }

  const cdBytes = await readBlobSliceBytes(zipFile.slice(cdOffset, cdOffset + cdSize), cdSize, zipFile.name);
  const cdView = new DataView(cdBytes.buffer, cdBytes.byteOffset, cdBytes.byteLength);

  const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const utf8LenientDecoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });

  interface RawLayoutSpan {
    readonly index: number;
    readonly localHeaderOffset: number;
    readonly minEndOffset: number;
  }

  const parsedEntries: Omit<ZipCentralEntry, 'nextBoundaryOffset'>[] = [];
  const layoutSpans: RawLayoutSpan[] = [];
  const seenNormalizedPaths = new Set<string>();
  let cursor = 0;

  while (cursor < cdBytes.byteLength) {
    if (parsedEntries.length >= limits.maxZipEntries) {
      throw new RecallArchiveError(
        'ARCHIVE_LIMIT_EXCEEDED',
        'ZIP 档案目录条目总数超出允许的安全上限',
        zipFile.name,
      );
    }
    if (cursor + ZIP_CENTRAL_HEADER_FIXED_BYTES > cdBytes.byteLength) {
      throw new RecallArchiveError('INVALID_ZIP_FORMAT', 'ZIP 中央目录条目头已截断', zipFile.name);
    }
    if (cdView.getUint32(cursor, true) !== ZIP_CENTRAL_DIR_HEADER_SIG) {
      throw new RecallArchiveError('INVALID_ZIP_FORMAT', 'ZIP 中央目录条目签名损坏', zipFile.name);
    }

    const versionMadeBy = cdView.getUint16(cursor + 4, true);
    const flags = cdView.getUint16(cursor + 8, true);
    const compressionMethod = cdView.getUint16(cursor + 10, true);
    const crc32 = cdView.getUint32(cursor + 16, true);
    const compSize32 = cdView.getUint32(cursor + 20, true);
    const uncompSize32 = cdView.getUint32(cursor + 24, true);
    const fileNameLen = cdView.getUint16(cursor + 28, true);
    const extraLen = cdView.getUint16(cursor + 30, true);
    const commentLen = cdView.getUint16(cursor + 32, true);
    const diskStart16 = cdView.getUint16(cursor + 34, true);
    const externalAttrs = cdView.getUint32(cursor + 38, true);
    const localOffset32 = cdView.getUint32(cursor + 42, true);

    const nameStart = cursor + ZIP_CENTRAL_HEADER_FIXED_BYTES;
    const extraStart = nameStart + fileNameLen;
    const commentStart = extraStart + extraLen;
    const entryEnd = commentStart + commentLen;
    if (entryEnd > cdBytes.byteLength) {
      throw new RecallArchiveError('INVALID_ZIP_FORMAT', 'ZIP 中央目录条目可变字段越界截断', zipFile.name);
    }

    const rawNameBytes = new Uint8Array(fileNameLen);
    rawNameBytes.set(cdBytes.subarray(nameStart, extraStart));
    if (rawNameBytes.byteLength === 0 || hasAsciiControlBytes(rawNameBytes)) {
      throw new RecallArchiveError('UNSAFE_ARCHIVE_PATH', 'ZIP 条目文件名包含空字节或控制字符', zipFile.name);
    }

    let rawEntryName: string;
    try {
      rawEntryName =
        (flags & 0x0800) !== 0
          ? utf8FatalDecoder.decode(rawNameBytes)
          : utf8LenientDecoder.decode(rawNameBytes);
    } catch {
      throw new RecallArchiveError('INVALID_ARCHIVE_ENCODING', 'ZIP 条目 UTF-8 文件名编码损坏', zipFile.name);
    }

    const { normalizedPath, segments, isDirectory: hasTrailingSlash } = normalizeSafeArchivePath(
      rawEntryName,
      true,
    );
    const { isAttrDirectory } = assertSafeZipExternalAttributes(
      versionMadeBy,
      externalAttrs,
      normalizedPath,
    );
    const isDirectory = hasTrailingSlash || isAttrDirectory;

    const extraBytes = cdBytes.subarray(extraStart, commentStart);
    const z64 = parseZip64ExtraFields(
      extraBytes,
      uncompSize32 === UINT32_MAX,
      compSize32 === UINT32_MAX,
      localOffset32 === UINT32_MAX,
      diskStart16 === UINT16_MAX,
      normalizedPath,
    );

    const diskStart = z64.diskStart ?? diskStart16;
    if (diskStart !== 0) {
      throw new RecallArchiveError('UNSUPPORTED_ZIP_FEATURE', '不支持分卷多盘 ZIP 条目', normalizedPath);
    }

    const compressedSize = z64.compressedSize ?? compSize32;
    const uncompressedSize = z64.uncompressedSize ?? uncompSize32;
    const localHeaderOffset = z64.localHeaderOffset ?? localOffset32;

    if (!isDirectory && seenNormalizedPaths.has(normalizedPath)) {
      throw new RecallArchiveError(
        'DUPLICATE_ARCHIVE_FILE',
        'ZIP 档案中存在重复的文件路径条目',
        normalizedPath,
      );
    }
    if (!isDirectory) {
      seenNormalizedPaths.add(normalizedPath);
    }

    // Require strict UTF-8 path encoding if this entry matches an official shard.
    const shardPreview = matchArchiveShardPath(segments, isDirectory, normalizedPath);
    if (shardPreview && (flags & 0x0800) === 0) {
      try {
        utf8FatalDecoder.decode(rawNameBytes);
      } catch {
        throw new RecallArchiveError(
          'INVALID_ARCHIVE_ENCODING',
          '官方档案分片路径不是合法的 UTF-8 编码',
          normalizedPath,
        );
      }
    }

    const minEndOffset =
      localHeaderOffset + ZIP_LOCAL_HEADER_FIXED_BYTES + fileNameLen + compressedSize;
    layoutSpans.push({
      index: parsedEntries.length,
      localHeaderOffset,
      minEndOffset,
    });

    parsedEntries.push({
      rawNameBytes,
      normalizedPath,
      isDirectory,
      flags,
      compressionMethod,
      crc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });

    cursor = entryEnd;
  }

  if (parsedEntries.length !== totalEntries) {
    throw new RecallArchiveError(
      'INVALID_ZIP_FORMAT',
      'ZIP 中央目录实际条目数与 EOCD 声明不一致',
      zipFile.name,
    );
  }

  // Verify global non-overlapping entry layout across all Central Directory records.
  layoutSpans.sort((a, b) => a.localHeaderOffset - b.localHeaderOffset);
  const nextBoundaryByIndex = new Array<number>(parsedEntries.length);
  for (let i = 0; i < layoutSpans.length; i += 1) {
    const current = layoutSpans[i]!;
    const nextOffset = i + 1 < layoutSpans.length ? layoutSpans[i + 1]!.localHeaderOffset : cdOffset;
    if (current.localHeaderOffset < 0 || current.minEndOffset > nextOffset) {
      throw new RecallArchiveError(
        'CORRUPT_ZIP_ENTRY',
        '检测到重叠或越界的 ZIP 数据块偏移，拒绝解压',
        parsedEntries[current.index]?.normalizedPath,
      );
    }
    nextBoundaryByIndex[current.index] = nextOffset;
  }

  const matchedShards: MatchedZipShard[] = [];
  const seenSlots = new Set<string>();
  let activeScopeKey: string | null = null;

  for (let idx = 0; idx < parsedEntries.length; idx += 1) {
    const baseEntry = parsedEntries[idx]!;
    const segments = baseEntry.normalizedPath.split('/');
    const shard = matchArchiveShardPath(segments, baseEntry.isDirectory, baseEntry.normalizedPath);
    if (!shard) continue;

    if (activeScopeKey === null) {
      activeScopeKey = shard.scopeKey;
    } else if (activeScopeKey !== shard.scopeKey) {
      throw new RecallArchiveError(
        'AMBIGUOUS_ARCHIVE_LAYOUT',
        'ZIP 档案中存在来自不同目录层级的 account/tweets 分片，拒绝混读',
        baseEntry.normalizedPath,
      );
    }

    if (seenSlots.has(shard.slotKey)) {
      throw new RecallArchiveError(
        'DUPLICATE_ARCHIVE_FILE',
        '检测到重复或冲突的档案分片槽位（如同时存在 tweets.js 与 tweet.js）',
        baseEntry.normalizedPath,
      );
    }
    seenSlots.add(shard.slotKey);

    matchedShards.push({
      shard,
      entry: {
        ...baseEntry,
        nextBoundaryOffset: nextBoundaryByIndex[idx]!,
      },
    });
    if (matchedShards.length > limits.maxRelevantFiles) {
      throw new RecallArchiveError(
        'ARCHIVE_LIMIT_EXCEEDED',
        '官方档案 account/tweets 分片数量超出允许上限',
        baseEntry.normalizedPath,
      );
    }
  }

  return { cdOffset, matchedShards };
}

function validateMatchedZipEntryHeaders(entry: ZipCentralEntry, limits: ResolvedArchiveLimits): void {
  if ((entry.flags & 0x0001) !== 0 || (entry.flags & 0x0040) !== 0 || entry.compressionMethod === 99) {
    throw new RecallArchiveError(
      'ENCRYPTED_ARCHIVE_UNSUPPORTED',
      '不支持读取加密的 ZIP 档案分片',
      entry.normalizedPath,
    );
  }
  if (
    entry.compressionMethod !== ZIP_METHOD_STORE &&
    entry.compressionMethod !== ZIP_METHOD_DEFLATE
  ) {
    throw new RecallArchiveError(
      'UNSUPPORTED_COMPRESSION_METHOD',
      `不支持 ZIP 压缩算法编号 ${entry.compressionMethod}，仅支持标准 Store / Deflate`,
      entry.normalizedPath,
    );
  }
  if (entry.uncompressedSize > limits.maxSingleFileBytes || entry.compressedSize > limits.maxSingleFileBytes) {
    throw new RecallArchiveError(
      'ARCHIVE_LIMIT_EXCEEDED',
      '单个档案分片体积超出允许上限',
      entry.normalizedPath,
    );
  }
  if (entry.compressionMethod === ZIP_METHOD_STORE && entry.compressedSize !== entry.uncompressedSize) {
    throw new RecallArchiveError(
      'CORRUPT_ZIP_ENTRY',
      '未压缩（Store）ZIP 条目的压缩前后体积不一致',
      entry.normalizedPath,
    );
  }
  if (entry.compressionMethod === ZIP_METHOD_DEFLATE && entry.compressedSize === 0) {
    throw new RecallArchiveError(
      'CORRUPT_ZIP_ENTRY',
      'Deflate 压缩流字节长度为 0，条目已损坏',
      entry.normalizedPath,
    );
  }
  if (
    entry.compressionMethod === ZIP_METHOD_DEFLATE &&
    entry.uncompressedSize > ZIP_RATIO_MIN_UNCOMPRESSED_BYTES &&
    entry.uncompressedSize > Math.max(1, entry.compressedSize) * limits.maxCompressionRatio
  ) {
    throw new RecallArchiveError(
      'ZIP_BOMB_DETECTED',
      '检测到异常高压缩比的 ZIP 膨胀分片，已拒绝解压',
      entry.normalizedPath,
    );
  }
}

async function resolveVerifiedZipEntryDataBlob(
  zipFile: File,
  entry: ZipCentralEntry,
  cdOffset: number,
): Promise<Blob> {
  const fixedHeaderEnd = entry.localHeaderOffset + ZIP_LOCAL_HEADER_FIXED_BYTES;
  if (fixedHeaderEnd > entry.nextBoundaryOffset || fixedHeaderEnd > cdOffset) {
    throw new RecallArchiveError('CORRUPT_ZIP_ENTRY', 'ZIP 本地文件头偏移越界', entry.normalizedPath);
  }

  const lfhBytes = await readBlobSliceBytes(
    zipFile.slice(entry.localHeaderOffset, fixedHeaderEnd),
    ZIP_LOCAL_HEADER_FIXED_BYTES,
    entry.normalizedPath,
  );
  const lfhView = new DataView(lfhBytes.buffer, lfhBytes.byteOffset, lfhBytes.byteLength);

  if (lfhView.getUint32(0, true) !== ZIP_LOCAL_FILE_HEADER_SIG) {
    throw new RecallArchiveError('CORRUPT_ZIP_ENTRY', 'ZIP 本地文件头签名无效', entry.normalizedPath);
  }

  const localFlags = lfhView.getUint16(6, true);
  const localMethod = lfhView.getUint16(8, true);
  const localCrc32 = lfhView.getUint32(14, true);
  const localComp32 = lfhView.getUint32(18, true);
  const localUncomp32 = lfhView.getUint32(22, true);
  const localNameLen = lfhView.getUint16(26, true);
  const localExtraLen = lfhView.getUint16(28, true);

  if ((localFlags & 0x0041) !== 0) {
    throw new RecallArchiveError(
      'ENCRYPTED_ARCHIVE_UNSUPPORTED',
      'ZIP 本地文件头标记为加密条目，拒绝读取',
      entry.normalizedPath,
    );
  }
  if (localMethod !== entry.compressionMethod) {
    throw new RecallArchiveError(
      'CORRUPT_ZIP_ENTRY',
      'ZIP 本地文件头与中央目录的压缩方式不一致',
      entry.normalizedPath,
    );
  }
  if (localNameLen !== entry.rawNameBytes.byteLength) {
    throw new RecallArchiveError(
      'CORRUPT_ZIP_ENTRY',
      'ZIP 本地文件头与中央目录的文件名长度不一致（拒绝偏移伪造）',
      entry.normalizedPath,
    );
  }

  const hasDataDescriptor = (localFlags & 0x0008) !== 0 || (entry.flags & 0x0008) !== 0;
  if (!hasDataDescriptor) {
    const crcMatches = localCrc32 === entry.crc32;
    const compMatches = localComp32 === UINT32_MAX || localComp32 === entry.compressedSize;
    const uncompMatches = localUncomp32 === UINT32_MAX || localUncomp32 === entry.uncompressedSize;
    if (!crcMatches || !compMatches || !uncompMatches) {
      throw new RecallArchiveError(
        'CORRUPT_ZIP_ENTRY',
        'ZIP 本地文件头与中央目录的校验值或体积声明不一致',
        entry.normalizedPath,
      );
    }
  } else {
    if (
      (localCrc32 !== 0 && localCrc32 !== entry.crc32) ||
      (localComp32 !== 0 && localComp32 !== UINT32_MAX && localComp32 !== entry.compressedSize) ||
      (localUncomp32 !== 0 && localUncomp32 !== UINT32_MAX && localUncomp32 !== entry.uncompressedSize)
    ) {
      throw new RecallArchiveError(
        'CORRUPT_ZIP_ENTRY',
        'ZIP 流式本地文件头包含矛盾的长度或 CRC 字段',
        entry.normalizedPath,
      );
    }
  }

  const nameEnd = fixedHeaderEnd + localNameLen;
  const dataStart = nameEnd + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > entry.nextBoundaryOffset || dataEnd > cdOffset) {
    throw new RecallArchiveError(
      'CORRUPT_ZIP_ENTRY',
      'ZIP 本地文件数据区超出条目边界',
      entry.normalizedPath,
    );
  }

  const localNameBytes = await readBlobSliceBytes(
    zipFile.slice(fixedHeaderEnd, nameEnd),
    localNameLen,
    entry.normalizedPath,
  );
  if (!bytesEqual(localNameBytes, entry.rawNameBytes)) {
    throw new RecallArchiveError(
      'CORRUPT_ZIP_ENTRY',
      'ZIP 本地文件头与中央目录的文件名内容不一致（拒绝跨条目混淆）',
      entry.normalizedPath,
    );
  }

  return zipFile.slice(dataStart, dataEnd);
}

interface StreamDecodeTracker {
  totalTextBytes: number;
  totalChars: number;
}

async function decodeBoundedUtf8Stream(params: {
  readonly byteStream: ReadableStream<Uint8Array>;
  readonly fileLabel: string;
  readonly limits: ResolvedArchiveLimits;
  readonly tracker: StreamDecodeTracker;
  readonly expectedBytes?: number;
  readonly expectedCrc32?: number;
  readonly compressedBytes?: number;
  readonly checkCompressionRatio?: boolean;
}): Promise<string> {
  const reader = params.byteStream.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const textChunks: string[] = [];
  let entryBytes = 0;
  let crc = 0xffffffff;

  try {
    while (true) {
      let step: ReadableStreamReadResult<Uint8Array>;
      try {
        step = await reader.read();
      } catch {
        throw new RecallArchiveError(
          'CORRUPT_ZIP_ENTRY',
          '档案压缩数据流损坏或提前截断，解压失败',
          params.fileLabel,
        );
      }
      if (step.done) break;

      const chunk = step.value;
      if (!(chunk instanceof Uint8Array)) {
        throw new RecallArchiveError('CORRUPT_ZIP_ENTRY', '档案读取流返回了无效的数据块', params.fileLabel);
      }
      if (chunk.byteLength === 0) continue;

      entryBytes += chunk.byteLength;
      params.tracker.totalTextBytes += chunk.byteLength;

      if (entryBytes > params.limits.maxSingleFileBytes) {
        throw new RecallArchiveError(
          'ARCHIVE_LIMIT_EXCEEDED',
          '单个档案分片解压后体积超出允许上限',
          params.fileLabel,
        );
      }
      if (params.tracker.totalTextBytes > params.limits.maxTotalTextBytes) {
        throw new RecallArchiveError(
          'ARCHIVE_LIMIT_EXCEEDED',
          '官方档案全部分片总文本字节数超出允许上限',
          params.fileLabel,
        );
      }
      const exceedsRatioLimit =
        params.checkCompressionRatio === true &&
        params.compressedBytes !== undefined &&
        entryBytes > Math.max(1, params.compressedBytes) * params.limits.maxCompressionRatio;
      const exceedsDeclaredLength =
        params.expectedBytes !== undefined && entryBytes > params.expectedBytes;

      if (exceedsRatioLimit && (entryBytes >= ZIP_RATIO_MIN_UNCOMPRESSED_BYTES || exceedsDeclaredLength)) {
        throw new RecallArchiveError(
          'ZIP_BOMB_DETECTED',
          '解压过程中检测到异常高压缩比膨胀流，已立即中止',
          params.fileLabel,
        );
      }
      if (exceedsDeclaredLength) {
        throw new RecallArchiveError(
          'CORRUPT_ZIP_ENTRY',
          '解压后实际字节数超出 ZIP 目录声明长度',
          params.fileLabel,
        );
      }

      if (params.expectedCrc32 !== undefined) {
        crc = updateCrc32(crc, chunk);
      }

      let decodedPart: string;
      try {
        decodedPart = decoder.decode(chunk, { stream: true });
      } catch {
        throw new RecallArchiveError(
          'INVALID_ARCHIVE_ENCODING',
          '档案分片不是合法的 UTF-8 文本编码',
          params.fileLabel,
        );
      }

      if (decodedPart.length > 0) {
        params.tracker.totalChars += decodedPart.length;
        if (params.tracker.totalChars > params.limits.maxTotalChars) {
          throw new RecallArchiveError(
            'ARCHIVE_LIMIT_EXCEEDED',
            '档案总字符数超出允许上限',
            params.fileLabel,
          );
        }
        textChunks.push(decodedPart);
      }
    }

    let tailPart: string;
    try {
      tailPart = decoder.decode();
    } catch {
      throw new RecallArchiveError(
        'INVALID_ARCHIVE_ENCODING',
        '档案分片末尾存在不完整的 UTF-8 字节序列',
        params.fileLabel,
      );
    }
    if (tailPart.length > 0) {
      params.tracker.totalChars += tailPart.length;
      if (params.tracker.totalChars > params.limits.maxTotalChars) {
        throw new RecallArchiveError(
          'ARCHIVE_LIMIT_EXCEEDED',
          '档案总字符数超出允许上限',
          params.fileLabel,
        );
      }
      textChunks.push(tailPart);
    }

    if (params.expectedBytes !== undefined && entryBytes !== params.expectedBytes) {
      throw new RecallArchiveError(
        'CORRUPT_ZIP_ENTRY',
        '档案分片实际读取字节数与声明长度不一致（文件可能被截断）',
        params.fileLabel,
      );
    }
    if (params.expectedCrc32 !== undefined) {
      const actualCrc32 = (crc ^ 0xffffffff) >>> 0;
      if (actualCrc32 !== params.expectedCrc32) {
        throw new RecallArchiveError(
          'CORRUPT_ZIP_ENTRY',
          'ZIP 档案分片 CRC-32 完整性校验失败，数据已损坏',
          params.fileLabel,
        );
      }
    }

    return textChunks.join('');
  } catch (err) {
    await reader.cancel().catch(() => undefined);
    throw err;
  } finally {
    reader.releaseLock();
  }
}

function compareShardOrder(a: ArchiveShardMatch, b: ArchiveShardMatch): number {
  if (a.kind !== b.kind) return a.kind === 'account' ? -1 : 1;
  return a.partIndex - b.partIndex;
}

function assertRequiredShardsPresent<T extends { readonly shard: ArchiveShardMatch }>(
  matched: readonly T[],
): void {
  const hasAccount = matched.some(item => item.shard.kind === 'account');
  if (!hasAccount) {
    throw new RecallArchiveError(
      'MISSING_ACCOUNT_FILE',
      '未在所选档案中找到官方 account.js，无法核验不可变账号归属',
    );
  }
  const hasTweets = matched.some(item => item.shard.kind === 'tweets');
  if (!hasTweets) {
    throw new RecallArchiveError(
      'MISSING_TWEETS_FILE',
      '未在所选档案中找到官方 tweets.js 或 tweets-partN.js 分片',
    );
  }
}

function collectExplicitAccountIds(values: readonly unknown[]): {
  readonly ids: readonly string[];
  readonly hasMalformed: boolean;
} {
  const distinct = new Set<string>();
  let hasMalformed = false;
  for (const v of values) {
    if (v === undefined || v === null || v === '') continue;
    if (typeof v === 'string') {
      const trimmed = v.trim();
      if (!trimmed) continue;
      if (ACCOUNT_ID_PATTERN.test(trimmed)) distinct.add(trimmed);
      else hasMalformed = true;
    } else if (typeof v === 'number') {
      if (Number.isSafeInteger(v) && v >= 0) {
        const asStr = String(v);
        if (ACCOUNT_ID_PATTERN.test(asStr)) distinct.add(asStr);
        else hasMalformed = true;
      } else {
        hasMalformed = true;
      }
    } else {
      hasMalformed = true;
    }
  }
  return { ids: [...distinct], hasMalformed };
}

function extractVerifiedAccountMetadata(
  accountItems: readonly unknown[],
  fileName: string,
): { readonly ownerAccountId: string; readonly displayHandle: string } {
  if (accountItems.length !== 1 || !isPlainObject(accountItems[0])) {
    throw new RecallArchiveError(
      'INVALID_ACCOUNT_SCHEMA',
      'account.js 必须且只能包含单个合法账号对象',
      fileName,
    );
  }

  const wrapper = accountItems[0];
  if (
    !Object.hasOwn(wrapper, 'account') ||
    Object.keys(wrapper).length !== 1 ||
    !isPlainObject(wrapper.account)
  ) {
    throw new RecallArchiveError(
      'INVALID_ACCOUNT_SCHEMA',
      'account.js 顶层包装结构非法或包含未知额外字段',
      fileName,
    );
  }

  const accountObj = wrapper.account;
  const acctIds = collectExplicitAccountIds([
    accountObj.accountId,
    accountObj.account_id,
    accountObj.id,
    accountObj.id_str,
    accountObj.user_id,
    accountObj.user_id_str,
  ]);
  if (acctIds.hasMalformed || acctIds.ids.length !== 1) {
    throw new RecallArchiveError(
      'INVALID_ACCOUNT_SCHEMA',
      'account.js 缺少唯一有效的不可变 accountId 或包含矛盾 ID 字段',
      fileName,
    );
  }

  const rawUsername = accountObj.username;
  let displayHandle = 'self';
  if (rawUsername !== undefined && rawUsername !== null && rawUsername !== '') {
    if (typeof rawUsername !== 'string') {
      throw new RecallArchiveError(
        'INVALID_ACCOUNT_SCHEMA',
        'account.js 中的 username 字段类型非法',
        fileName,
      );
    }
    const trimmedUsername = rawUsername.trim();
    if (trimmedUsername.length > 0) {
      const handleMatch = HANDLE_PATTERN.exec(trimmedUsername);
      if (!handleMatch) {
        throw new RecallArchiveError(
          'INVALID_ACCOUNT_SCHEMA',
          'account.js 中的 username 账号名格式非法',
          fileName,
        );
      }
      displayHandle = handleMatch[1]!.toLowerCase();
    }
  }

  return {
    ownerAccountId: acctIds.ids[0]!,
    displayHandle,
  };
}

function validateAndSummarizeArchiveFiles(
  extractedFiles: RecallArchiveTextFile[],
  limits: ResolvedArchiveLimits,
): RecallArchiveReadResult {
  let ownerAccountId: string | null = null;
  let displayHandle = 'self';
  let rawTweetCount = 0;

  for (const item of extractedFiles) {
    const unwrapped = unwrapOfficialArchiveJsonArray(item.fileName, item.content);
    if (!unwrapped.ok) {
      const mappedCode: RecallArchiveErrorCode =
        unwrapped.code === 'INVALID_ARCHIVE_JSON' ? 'INVALID_ARCHIVE_JSON' : 'INVALID_ARCHIVE_WRAPPER';
      throw new RecallArchiveError(mappedCode, unwrapped.error, item.fileName);
    }

    if (unwrapped.descriptor.kind === 'account') {
      const meta = extractVerifiedAccountMetadata(unwrapped.items, item.fileName);
      ownerAccountId = meta.ownerAccountId;
      displayHandle = meta.displayHandle;
    } else {
      rawTweetCount += unwrapped.items.length;
      if (rawTweetCount > limits.maxRawTweets) {
        throw new RecallArchiveError(
          'ARCHIVE_LIMIT_EXCEEDED',
          '档案推文原始总条数超出允许上限',
          item.fileName,
        );
      }
    }
  }

  if (ownerAccountId === null) {
    throw new RecallArchiveError(
      'MISSING_ACCOUNT_FILE',
      '缺少有效的官方档案 account.js，无法确认账号归属',
    );
  }

  return {
    ownerAccountId,
    displayHandle,
    files: extractedFiles,
  };
}

async function readZipRecallArchive(
  zipFile: File,
  limits: ResolvedArchiveLimits,
): Promise<RecallArchiveReadResult> {
  if (typeof DecompressionStream !== 'function') {
    throw new RecallArchiveError(
      'UNSUPPORTED_ZIP_FEATURE',
      '当前浏览器运行环境不支持标准 DecompressionStream 解压能力',
      zipFile.name,
    );
  }

  const { cdOffset, matchedShards } = await parseZipCentralDirectory(zipFile, limits);
  assertRequiredShardsPresent(matchedShards);

  const ordered = [...matchedShards].sort((a, b) => compareShardOrder(a.shard, b.shard));

  let declaredUncompressedSum = 0;
  for (const { entry } of ordered) {
    validateMatchedZipEntryHeaders(entry, limits);
    declaredUncompressedSum += entry.uncompressedSize;
    if (declaredUncompressedSum > limits.maxTotalTextBytes) {
      throw new RecallArchiveError(
        'ARCHIVE_LIMIT_EXCEEDED',
        '官方档案全部分片声明总字节数超出允许上限',
        entry.normalizedPath,
      );
    }
  }

  const tracker: StreamDecodeTracker = { totalTextBytes: 0, totalChars: 0 };
  const extractedFiles: RecallArchiveTextFile[] = [];

  for (const { shard, entry } of ordered) {
    const compressedSlice = await resolveVerifiedZipEntryDataBlob(zipFile, entry, cdOffset);
    const byteStream =
      entry.compressionMethod === ZIP_METHOD_DEFLATE
        ? compressedSlice.stream().pipeThrough(new DecompressionStream('deflate-raw'))
        : compressedSlice.stream();

    const content = await decodeBoundedUtf8Stream({
      byteStream,
      fileLabel: entry.normalizedPath,
      limits,
      tracker,
      expectedBytes: entry.uncompressedSize,
      expectedCrc32: entry.crc32,
      compressedBytes: entry.compressedSize,
      checkCompressionRatio: entry.compressionMethod === ZIP_METHOD_DEFLATE,
    });

    extractedFiles.push({
      fileName: shard.canonicalFileName,
      content,
    });
  }

  return validateAndSummarizeArchiveFiles(extractedFiles, limits);
}

async function readExtractedRecallArchive(
  files: readonly File[],
  limits: ResolvedArchiveLimits,
): Promise<RecallArchiveReadResult> {
  const seenNormalizedPaths = new Set<string>();
  const seenSlots = new Set<string>();
  const matchedShards: MatchedExtractedShard[] = [];
  let activeScopeKey: string | null = null;

  for (const file of files) {
    const rawPath = getInputFilePath(file);
    const { normalizedPath, segments } = normalizeSafeArchivePath(rawPath, false);

    // Reject mixing loose `.zip` files with multi-file selection or multiple `.zip` archives.
    if (segments.length === 1 && isZipFileCandidate(file)) {
      throw new RecallArchiveError(
        'MIXED_ARCHIVE_INPUT',
        '不支持同时选择多个 ZIP 压缩包或混选 ZIP 与解压文件',
        normalizedPath,
      );
    }

    if (seenNormalizedPaths.has(normalizedPath)) {
      throw new RecallArchiveError(
        'DUPLICATE_ARCHIVE_FILE',
        '所选文件列表中存在重复的路径条目',
        normalizedPath,
      );
    }
    seenNormalizedPaths.add(normalizedPath);

    const shard = matchArchiveShardPath(segments, false, normalizedPath);
    if (!shard) {
      // Unrelated files (e.g. direct-messages.js, likes, media, nested assets) are never read.
      continue;
    }

    if (activeScopeKey === null) {
      activeScopeKey = shard.scopeKey;
    } else if (activeScopeKey !== shard.scopeKey) {
      throw new RecallArchiveError(
        'AMBIGUOUS_ARCHIVE_LAYOUT',
        '所选文件包含来自不同目录层级的 account/tweets 分片，拒绝混读',
        normalizedPath,
      );
    }

    if (seenSlots.has(shard.slotKey)) {
      throw new RecallArchiveError(
        'DUPLICATE_ARCHIVE_FILE',
        '检测到重复或冲突的档案分片槽位（如同时存在 tweets.js 与 tweet.js）',
        normalizedPath,
      );
    }
    seenSlots.add(shard.slotKey);

    matchedShards.push({ shard, file });
    if (matchedShards.length > limits.maxRelevantFiles) {
      throw new RecallArchiveError(
        'ARCHIVE_LIMIT_EXCEEDED',
        '官方档案 account/tweets 分片数量超出允许上限',
        normalizedPath,
      );
    }
  }

  assertRequiredShardsPresent(matchedShards);

  const ordered = [...matchedShards].sort((a, b) => compareShardOrder(a.shard, b.shard));

  let declaredTotalBytes = 0;
  for (const { file } of ordered) {
    const label = getInputFilePath(file);
    if (file.size > limits.maxSingleFileBytes) {
      throw new RecallArchiveError('ARCHIVE_LIMIT_EXCEEDED', '单个档案分片体积超出允许上限', label);
    }
    declaredTotalBytes += file.size;
    if (declaredTotalBytes > limits.maxTotalTextBytes) {
      throw new RecallArchiveError(
        'ARCHIVE_LIMIT_EXCEEDED',
        '官方档案全部分片总体积超出允许上限',
        label,
      );
    }
  }

  const tracker: StreamDecodeTracker = { totalTextBytes: 0, totalChars: 0 };
  const extractedFiles: RecallArchiveTextFile[] = [];

  for (const { shard, file } of ordered) {
    const label = getInputFilePath(file);
    const content = await decodeBoundedUtf8Stream({
      byteStream: file.stream(),
      fileLabel: label,
      limits,
      tracker,
      expectedBytes: file.size,
    });
    extractedFiles.push({
      fileName: shard.canonicalFileName,
      content,
    });
  }

  return validateAndSummarizeArchiveFiles(extractedFiles, limits);
}

/**
 * Safely reads an official X archive `.zip` or extracted archive files/directory in the browser
 * using standard Web APIs with bounded memory, zero `eval`, zero network I/O, and zero reading of
 * DMs or unrelated media/metadata files.
 */
export async function readRecallArchive(
  files: readonly File[],
  limits?: ReadRecallArchiveLimits,
): Promise<RecallArchiveReadResult> {
  const resolvedLimits = resolveLimits(limits);

  if (!Array.isArray(files) || files.length === 0) {
    throw new RecallArchiveError('EMPTY_ARCHIVE_INPUT', '未选择任何官方档案文件');
  }
  if (files.length > resolvedLimits.maxInputFiles) {
    throw new RecallArchiveError(
      'ARCHIVE_LIMIT_EXCEEDED',
      '所选目录包含的文件总数超出允许的安全扫描上限',
    );
  }

  for (const file of files) {
    if (!isValidBlobFile(file)) {
      throw new RecallArchiveError('INVALID_FILE_INPUT', '输入列表中包含无效的文件对象');
    }
  }

  if (files.length === 1) {
    const singleFile = files[0]!;
    normalizeSafeArchivePath(getInputFilePath(singleFile), false);
    if (isZipFileCandidate(singleFile)) {
      return readZipRecallArchive(singleFile, resolvedLimits);
    }
  }

  return readExtractedRecallArchive(files, resolvedLimits);
}
