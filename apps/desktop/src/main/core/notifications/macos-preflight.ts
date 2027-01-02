import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, lstat, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

export const EXPECTED_MAC_BUNDLE_ID = 'org.xhelper.desktop';

const OPAQUE_LAUNCH_TOKEN_RE = /^[A-Za-z0-9_-]{8,128}$/;
const BUNDLE_ID_RE = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const MAC_APP_EXEC_PATH_RE = /^(.*\.app)\/Contents\/MacOS\/([^/]+)$/;
const MAC_APP_DIR_NAME_RE = /(?:^|\/)[^/]+\.app$/;

export function resolveMacAppBundlePath(execPath: string): string | null {
  if (typeof execPath !== 'string' || execPath.length === 0) return null;
  const normalized = execPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const match = MAC_APP_EXEC_PATH_RE.exec(normalized);
  if (!match) return null;
  const bundlePath = match[1];
  const executableName = match[2];
  if (!bundlePath || !executableName || !MAC_APP_DIR_NAME_RE.test(bundlePath)) {
    return null;
  }
  return bundlePath;
}

export function isValidOpaqueRecallLaunchToken(token: unknown): token is string {
  return (
    typeof token === 'string' &&
    OPAQUE_LAUNCH_TOKEN_RE.test(token) &&
    !token.startsWith('part_')
  );
}

/**
 * Extracts an opaque notification identifier from macOS `app.on('ready', (_event, launchInfo))`
 * (`UNNotificationResponse`) when the app was cold-launched by clicking a Notification Center entry.
 * Rejects partition IDs, handles, URLs, or malformed values.
 */
export function extractMacLaunchNotificationToken(launchInfo: unknown): string | null {
  if (typeof launchInfo !== 'object' || launchInfo === null || Array.isArray(launchInfo)) {
    return null;
  }
  const record = launchInfo as Record<string, unknown>;
  if (isValidOpaqueRecallLaunchToken(record.identifier)) {
    return record.identifier;
  }
  return null;
}

export interface ParsedMacInfoPlist {
  readonly bundleIdentifier: string | null;
  readonly executableName: string | null;
  readonly packageType: string | null;
  readonly shortVersion: string | null;
}

function unescapeXmlEntities(raw: string): string {
  return raw
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

export function parseInfoPlistXml(xml: string): ParsedMacInfoPlist {
  const map = new Map<string, string>();
  const pairRe = /<key>\s*([^<]+?)\s*<\/key>\s*<string>\s*([^<]*?)\s*<\/string>/g;
  let match: RegExpExecArray | null;
  while ((match = pairRe.exec(xml)) !== null) {
    const key = unescapeXmlEntities(match[1] ?? '').trim();
    const val = unescapeXmlEntities(match[2] ?? '').trim();
    if (key && !map.has(key)) {
      map.set(key, val);
    }
  }
  const nonEmpty = (key: string): string | null => {
    const v = map.get(key);
    return v && v.length > 0 ? v : null;
  };
  return {
    bundleIdentifier: nonEmpty('CFBundleIdentifier'),
    executableName: nonEmpty('CFBundleExecutable'),
    packageType: nonEmpty('CFBundlePackageType'),
    shortVersion: nonEmpty('CFBundleShortVersionString'),
  };
}

function parseInfoPlistJsonObject(rawJson: string): ParsedMacInfoPlist | null {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const readStr = (key: string): string | null => {
      const val = obj[key];
      return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
    };
    return {
      bundleIdentifier: readStr('CFBundleIdentifier'),
      executableName: readStr('CFBundleExecutable'),
      packageType: readStr('CFBundlePackageType'),
      shortVersion: readStr('CFBundleShortVersionString'),
    };
  } catch {
    return null;
  }
}

export interface ParsedCodesignDisplay {
  readonly isUnsigned: boolean;
  readonly isAdhoc: boolean;
  readonly identifier: string | null;
  readonly teamIdentifier: string | null;
  readonly authorities: readonly string[];
  readonly hasHardenedRuntime: boolean;
  readonly isAppleDeveloperSigned: boolean;
}

export function parseCodesignDisplayOutput(rawOutput: string): ParsedCodesignDisplay {
  const isUnsigned = /not signed at all/i.test(rawOutput);
  const isAdhoc =
    /^Signature=adhoc\s*$/m.test(rawOutput) || /^CodeDirectory\b.*?\badhoc\b/m.test(rawOutput);

  const idMatch = /^Identifier=(.+)$/m.exec(rawOutput);
  const identifier = idMatch?.[1]?.trim() ? idMatch[1].trim() : null;

  const teamMatch = /^TeamIdentifier=(.+)$/m.exec(rawOutput);
  const rawTeam = teamMatch?.[1]?.trim() ?? '';
  const teamIdentifier =
    rawTeam.length > 0 && rawTeam.toLowerCase() !== 'not set' ? rawTeam : null;

  const authorities: string[] = [];
  const authRe = /^Authority=(.+)$/gm;
  let authMatch: RegExpExecArray | null;
  while ((authMatch = authRe.exec(rawOutput)) !== null) {
    const auth = authMatch[1]?.trim();
    if (auth) authorities.push(auth);
  }

  const hasHardenedRuntime = /^CodeDirectory\b.*?\bruntime\b/m.test(rawOutput);
  const isAppleDeveloperSigned =
    !isUnsigned && !isAdhoc && authorities.length > 0 && teamIdentifier !== null;

  return {
    isUnsigned,
    isAdhoc,
    identifier,
    teamIdentifier,
    authorities,
    hasHardenedRuntime,
    isAppleDeveloperSigned,
  };
}

export interface ReadOnlyCommandResult {
  readonly ok: boolean;
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type ReadOnlyCommandRunner = (
  command: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<ReadOnlyCommandResult>;

export interface ReadOnlyFileStat {
  readonly isDirectory: boolean;
  readonly isFile: boolean;
  readonly isSymbolicLink: boolean;
  readonly mode: number;
}

export interface ReadOnlyPreflightFsPort {
  lstat(targetPath: string): Promise<ReadOnlyFileStat>;
  readFileUtf8(targetPath: string): Promise<string>;
  canExecute(targetPath: string): Promise<boolean>;
}

export const defaultReadOnlyPreflightFs: ReadOnlyPreflightFsPort = {
  async lstat(targetPath: string): Promise<ReadOnlyFileStat> {
    const st = await lstat(targetPath);
    return {
      isDirectory: st.isDirectory(),
      isFile: st.isFile(),
      isSymbolicLink: st.isSymbolicLink(),
      mode: st.mode,
    };
  },
  async readFileUtf8(targetPath: string): Promise<string> {
    return await readFile(targetPath, 'utf8');
  },
  async canExecute(targetPath: string): Promise<boolean> {
    try {
      await access(targetPath, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
};

export const defaultReadOnlyCommandRunner: ReadOnlyCommandRunner = (
  command,
  args,
  timeoutMs,
) =>
  new Promise(resolve => {
    execFile(
      command,
      [...args],
      {
        timeout: timeoutMs,
        maxBuffer: 512 * 1024,
        env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({
            ok: true,
            code: 0,
            stdout: stdout ?? '',
            stderr: stderr ?? '',
          });
          return;
        }
        const exitCode = typeof error.code === 'number' ? error.code : null;
        resolve({
          ok: false,
          code: exitCode,
          stdout: stdout ?? '',
          stderr: stderr ?? error.message,
        });
      },
    );
  });

async function readParsedInfoPlist(
  plistPath: string,
  platform: NodeJS.Platform,
  fsPort: ReadOnlyPreflightFsPort,
  runCommand: ReadOnlyCommandRunner,
  timeoutMs: number,
): Promise<ParsedMacInfoPlist | null> {
  let rawContent: string;
  try {
    rawContent = await fsPort.readFileUtf8(plistPath);
  } catch {
    return null;
  }

  if (!rawContent.startsWith('bplist00')) {
    const xmlParsed = parseInfoPlistXml(rawContent);
    if (xmlParsed.bundleIdentifier || xmlParsed.executableName || xmlParsed.packageType) {
      return xmlParsed;
    }
  }

  if (platform === 'darwin') {
    const converted = await runCommand(
      '/usr/bin/plutil',
      ['-convert', 'json', '-o', '-', plistPath],
      timeoutMs,
    );
    if (converted.ok) {
      return parseInfoPlistJsonObject(converted.stdout);
    }
  }
  return null;
}

export interface MacCodeSignatureCheckDeps {
  readonly platform?: NodeJS.Platform;
  readonly expectedBundleId?: string;
  readonly timeoutMs?: number;
  readonly fs?: ReadOnlyPreflightFsPort;
  readonly execCommand?: ReadOnlyCommandRunner;
}

/**
 * Strictly read-only macOS `.app` bundle & cryptographic code-signature verification:
 * - Never touches Keychain (`security` CLI is never called), never modifies files, never signs.
 * - Requires a real `.app` directory (not symlink), valid `Contents/Info.plist` (`CFBundleIdentifier`),
 *   executable `Contents/MacOS/<CFBundleExecutable>`, non-adhoc Apple code signature with
 *   `Authority` + `TeamIdentifier` + matching `Identifier`, AND passing `codesign --verify --deep --strict`.
 */
export async function defaultVerifyMacCodeSignature(
  bundlePath: string,
  deps: MacCodeSignatureCheckDeps = {},
): Promise<boolean> {
  if (typeof bundlePath !== 'string') return false;
  const normalized = bundlePath.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!MAC_APP_DIR_NAME_RE.test(normalized)) return false;

  const platform = deps.platform ?? process.platform;
  const timeoutMs = Math.max(200, deps.timeoutMs ?? 3000);
  const fsPort = deps.fs ?? defaultReadOnlyPreflightFs;
  const runCommand = deps.execCommand ?? defaultReadOnlyCommandRunner;

  let bundleStat: ReadOnlyFileStat;
  try {
    bundleStat = await fsPort.lstat(normalized);
  } catch {
    return false;
  }
  if (!bundleStat.isDirectory || bundleStat.isSymbolicLink) {
    return false;
  }

  const plistPath = join(normalized, 'Contents', 'Info.plist');
  let plistStat: ReadOnlyFileStat;
  try {
    plistStat = await fsPort.lstat(plistPath);
  } catch {
    return false;
  }
  if (!plistStat.isFile || plistStat.isSymbolicLink) {
    return false;
  }

  const plist = await readParsedInfoPlist(plistPath, platform, fsPort, runCommand, timeoutMs);
  if (
    !plist ||
    !plist.bundleIdentifier ||
    !BUNDLE_ID_RE.test(plist.bundleIdentifier) ||
    !plist.executableName ||
    plist.executableName.includes('/') ||
    plist.executableName.includes('\\')
  ) {
    return false;
  }
  if (deps.expectedBundleId && plist.bundleIdentifier !== deps.expectedBundleId) {
    return false;
  }

  const execPath = join(normalized, 'Contents', 'MacOS', plist.executableName);
  try {
    const execStat = await fsPort.lstat(execPath);
    if (!execStat.isFile || (execStat.mode & 0o111) === 0) {
      return false;
    }
  } catch {
    return false;
  }

  const displayRes = await runCommand(
    '/usr/bin/codesign',
    ['-dv', '--verbose=4', normalized],
    timeoutMs,
  );
  if (!displayRes.ok) {
    return false;
  }
  const parsedSig = parseCodesignDisplayOutput(`${displayRes.stdout}\n${displayRes.stderr}`);
  if (!parsedSig.isAppleDeveloperSigned || parsedSig.identifier !== plist.bundleIdentifier) {
    return false;
  }

  const verifyRes = await runCommand(
    '/usr/bin/codesign',
    ['--verify', '--deep', '--strict', '--verbose=2', normalized],
    timeoutMs,
  );
  return verifyRes.ok;
}

export type MacPreflightPermissionStatus =
  | 'granted'
  | 'denied'
  | 'undetermined'
  | 'unsupported'
  | 'unknown';

export type MacPreflightBlockerCode =
  | 'NOT_DARWIN'
  | 'HEADLESS_OR_NON_GUI_SESSION'
  | 'INVALID_APP_PATH'
  | 'BUNDLE_NOT_FOUND_OR_SYMLINK'
  | 'MISSING_OR_INVALID_INFO_PLIST'
  | 'BUNDLE_ID_MISMATCH'
  | 'INVALID_PACKAGE_TYPE'
  | 'MISSING_OR_NON_EXECUTABLE_BINARY'
  | 'MISSING_PACKAGED_RESOURCES'
  | 'UNSIGNED_BUNDLE'
  | 'ADHOC_SIGNATURE'
  | 'MISSING_APPLE_TEAM_OR_AUTHORITY'
  | 'SIGNATURE_IDENTIFIER_MISMATCH'
  | 'CODESIGN_VERIFY_FAILED'
  | 'NOTIFICATIONS_UNSUPPORTED'
  | 'MISSING_NATIVE_PERMISSION_API'
  | 'PERMISSION_NOT_GRANTED'
  | 'RELEASE_GATE_DISABLED';

export interface MacNotificationPreflightReport {
  readonly bundleName: string | null;
  readonly platform: {
    readonly current: NodeJS.Platform;
    readonly arch: string;
    readonly interactiveSessionLikely: boolean;
    readonly eligible: boolean;
  };
  readonly bundle: {
    readonly explicitAppPathValid: boolean;
    readonly isRealDirectory: boolean;
    readonly infoPlistFound: boolean;
    readonly bundleIdentifier: string | null;
    readonly expectedBundleId: string;
    readonly bundleIdMatches: boolean;
    readonly packageType: string | null;
    readonly shortVersion: string | null;
    readonly executableName: string | null;
    readonly executableFound: boolean;
    readonly executableModeOk: boolean;
    readonly asarFound: boolean;
    readonly sqliteWorkerFound: boolean;
    readonly eligible: boolean;
  };
  readonly signature: {
    readonly inspected: boolean;
    readonly isUnsigned: boolean;
    readonly isAdhoc: boolean;
    readonly identifier: string | null;
    readonly identifierMatchesBundle: boolean;
    readonly teamIdentifier: string | null;
    readonly authorityCount: number;
    readonly hasHardenedRuntime: boolean;
    readonly strictVerifyPassed: boolean;
    readonly eligible: boolean;
  };
  readonly permission: {
    readonly systemNotificationSupported: boolean;
    readonly systemSupportImpliesPermission: false;
    readonly nativePermissionApiAvailable: boolean;
    readonly authorizationStatus: MacPreflightPermissionStatus;
    readonly eligible: boolean;
  };
  readonly releaseGate: {
    readonly formalDeliveryEnabled: boolean;
    readonly eligible: boolean;
  };
  readonly blockers: readonly MacPreflightBlockerCode[];
  readonly readyForFormalDelivery: boolean;
}

export interface InspectMacNotificationPreflightOptions {
  readonly appBundlePath: string;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly expectedBundleId?: string;
  readonly systemNotificationSupported?: boolean;
  readonly nativePermissionApiAvailable?: boolean;
  readonly authorizationStatus?: MacPreflightPermissionStatus;
  readonly formalDeliveryEnabled?: boolean;
  readonly timeoutMs?: number;
  readonly fs?: ReadOnlyPreflightFsPort;
  readonly execCommand?: ReadOnlyCommandRunner;
}

export async function inspectMacNotificationPreflight(
  options: InspectMacNotificationPreflightOptions,
): Promise<MacNotificationPreflightReport> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env ?? process.env;
  const expectedBundleId = options.expectedBundleId ?? EXPECTED_MAC_BUNDLE_ID;
  const timeoutMs = Math.max(200, options.timeoutMs ?? 4000);
  const fsPort = options.fs ?? defaultReadOnlyPreflightFs;
  const runCommand = options.execCommand ?? defaultReadOnlyCommandRunner;

  const rawPath = typeof options.appBundlePath === 'string' ? options.appBundlePath.trim() : '';
  const normalizedPath = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const explicitAppPathValid =
    normalizedPath.length > 0 && MAC_APP_DIR_NAME_RE.test(normalizedPath);
  const bundleName = explicitAppPathValid ? basename(normalizedPath) : null;

  const isSshHeadless = Boolean((env.SSH_CONNECTION || env.SSH_TTY) && !env.TERM_PROGRAM);
  const interactiveSessionLikely = platform === 'darwin' && !isSshHeadless;
  const platformEligible = platform === 'darwin' && interactiveSessionLikely;

  const blockers: MacPreflightBlockerCode[] = [];
  if (platform !== 'darwin') {
    blockers.push('NOT_DARWIN');
  } else if (!interactiveSessionLikely) {
    blockers.push('HEADLESS_OR_NON_GUI_SESSION');
  }

  let isRealDirectory = false;
  let infoPlistFound = false;
  let parsedPlist: ParsedMacInfoPlist | null = null;
  let executableFound = false;
  let executableModeOk = false;
  let asarFound = false;
  let sqliteWorkerFound = false;

  if (!explicitAppPathValid) {
    blockers.push('INVALID_APP_PATH');
  } else {
    try {
      const st = await fsPort.lstat(normalizedPath);
      isRealDirectory = st.isDirectory && !st.isSymbolicLink;
    } catch {
      isRealDirectory = false;
    }

    if (!isRealDirectory) {
      blockers.push('BUNDLE_NOT_FOUND_OR_SYMLINK');
    } else {
      const plistPath = join(normalizedPath, 'Contents', 'Info.plist');
      try {
        const pst = await fsPort.lstat(plistPath);
        infoPlistFound = pst.isFile && !pst.isSymbolicLink;
      } catch {
        infoPlistFound = false;
      }

      if (infoPlistFound) {
        parsedPlist = await readParsedInfoPlist(
          plistPath,
          platform,
          fsPort,
          runCommand,
          timeoutMs,
        );
      }
      if (!infoPlistFound || !parsedPlist || !parsedPlist.bundleIdentifier) {
        blockers.push('MISSING_OR_INVALID_INFO_PLIST');
      } else {
        if (parsedPlist.bundleIdentifier !== expectedBundleId) {
          blockers.push('BUNDLE_ID_MISMATCH');
        }
        if (parsedPlist.packageType !== 'APPL') {
          blockers.push('INVALID_PACKAGE_TYPE');
        }
      }

      const execName = parsedPlist?.executableName ?? null;
      if (execName && !execName.includes('/') && !execName.includes('\\')) {
        const binPath = join(normalizedPath, 'Contents', 'MacOS', execName);
        try {
          const bst = await fsPort.lstat(binPath);
          executableFound = bst.isFile && !bst.isSymbolicLink;
          executableModeOk = executableFound && (bst.mode & 0o111) !== 0;
        } catch {
          executableFound = false;
          executableModeOk = false;
        }
      }
      if (!executableFound || !executableModeOk) {
        blockers.push('MISSING_OR_NON_EXECUTABLE_BINARY');
      }

      try {
        const asarSt = await fsPort.lstat(join(normalizedPath, 'Contents', 'Resources', 'app.asar'));
        asarFound = asarSt.isFile;
      } catch {
        asarFound = false;
      }
      try {
        const workerSt = await fsPort.lstat(
          join(
            normalizedPath,
            'Contents',
            'Resources',
            'app.asar.unpacked',
            'core-sqlite-worker.cjs',
          ),
        );
        sqliteWorkerFound = workerSt.isFile;
      } catch {
        sqliteWorkerFound = false;
      }
      if (!asarFound || !sqliteWorkerFound) {
        blockers.push('MISSING_PACKAGED_RESOURCES');
      }
    }
  }

  const bundleIdentifier = parsedPlist?.bundleIdentifier ?? null;
  const bundleIdMatches = bundleIdentifier === expectedBundleId;
  const packageType = parsedPlist?.packageType ?? null;
  const shortVersion = parsedPlist?.shortVersion ?? null;
  const executableName = parsedPlist?.executableName ?? null;

  const bundleEligible =
    explicitAppPathValid &&
    isRealDirectory &&
    infoPlistFound &&
    bundleIdMatches &&
    packageType === 'APPL' &&
    executableFound &&
    executableModeOk &&
    asarFound &&
    sqliteWorkerFound;

  let sigInspected = false;
  let isUnsigned = false;
  let isAdhoc = false;
  let sigIdentifier: string | null = null;
  let identifierMatchesBundle = false;
  let teamIdentifier: string | null = null;
  let authorityCount = 0;
  let hasHardenedRuntime = false;
  let strictVerifyPassed = false;

  if (platform === 'darwin' && explicitAppPathValid && isRealDirectory) {
    sigInspected = true;
    const displayRes = await runCommand(
      '/usr/bin/codesign',
      ['-dv', '--verbose=4', normalizedPath],
      timeoutMs,
    );
    const combinedDisplay = `${displayRes.stdout}\n${displayRes.stderr}`;
    const parsedSig = parseCodesignDisplayOutput(combinedDisplay);
    isUnsigned = !displayRes.ok && /not signed at all/i.test(combinedDisplay)
      ? true
      : parsedSig.isUnsigned;
    isAdhoc = parsedSig.isAdhoc;
    sigIdentifier = parsedSig.identifier;
    identifierMatchesBundle =
      bundleIdentifier !== null && sigIdentifier !== null && sigIdentifier === bundleIdentifier;
    teamIdentifier = parsedSig.teamIdentifier;
    authorityCount = parsedSig.authorities.length;
    hasHardenedRuntime = parsedSig.hasHardenedRuntime;

    if (isUnsigned || !displayRes.ok) {
      blockers.push('UNSIGNED_BUNDLE');
    } else if (isAdhoc) {
      blockers.push('ADHOC_SIGNATURE');
    } else if (!parsedSig.isAppleDeveloperSigned) {
      blockers.push('MISSING_APPLE_TEAM_OR_AUTHORITY');
    } else if (!identifierMatchesBundle) {
      blockers.push('SIGNATURE_IDENTIFIER_MISMATCH');
    }
    // Integrity and distribution eligibility are independent, including for ad hoc builds.
    if (displayRes.ok && !isUnsigned) {
      const verifyRes = await runCommand(
        '/usr/bin/codesign',
        ['--verify', '--deep', '--strict', '--verbose=2', normalizedPath],
        timeoutMs,
      );
      strictVerifyPassed = verifyRes.ok;
      if (!strictVerifyPassed) {
        blockers.push('CODESIGN_VERIFY_FAILED');
      }
    }
  }

  const signatureEligible =
    sigInspected &&
    !isUnsigned &&
    !isAdhoc &&
    authorityCount > 0 &&
    teamIdentifier !== null &&
    identifierMatchesBundle &&
    strictVerifyPassed;

  // OS notification capability NEVER implies user permission!
  const systemNotificationSupported = options.systemNotificationSupported === true;
  const nativePermissionApiAvailable = options.nativePermissionApiAvailable === true;
  const authorizationStatus: MacPreflightPermissionStatus = nativePermissionApiAvailable
    ? (options.authorizationStatus ?? 'unknown')
    : 'unknown';

  if (!nativePermissionApiAvailable) {
    blockers.push('MISSING_NATIVE_PERMISSION_API');
  } else if (!systemNotificationSupported) {
    blockers.push('NOTIFICATIONS_UNSUPPORTED');
  } else if (authorizationStatus !== 'granted') {
    blockers.push('PERMISSION_NOT_GRANTED');
  }

  const permissionEligible =
    systemNotificationSupported && nativePermissionApiAvailable && authorizationStatus === 'granted';

  const formalDeliveryEnabled = options.formalDeliveryEnabled === true;
  if (!formalDeliveryEnabled) {
    blockers.push('RELEASE_GATE_DISABLED');
  }

  return {
    bundleName,
    platform: {
      current: platform,
      arch,
      interactiveSessionLikely,
      eligible: platformEligible,
    },
    bundle: {
      explicitAppPathValid,
      isRealDirectory,
      infoPlistFound,
      bundleIdentifier,
      expectedBundleId,
      bundleIdMatches,
      packageType,
      shortVersion,
      executableName,
      executableFound,
      executableModeOk,
      asarFound,
      sqliteWorkerFound,
      eligible: bundleEligible,
    },
    signature: {
      inspected: sigInspected,
      isUnsigned,
      isAdhoc,
      identifier: sigIdentifier,
      identifierMatchesBundle,
      teamIdentifier,
      authorityCount,
      hasHardenedRuntime,
      strictVerifyPassed,
      eligible: signatureEligible,
    },
    permission: {
      systemNotificationSupported,
      systemSupportImpliesPermission: false,
      nativePermissionApiAvailable,
      authorizationStatus,
      eligible: permissionEligible,
    },
    releaseGate: {
      formalDeliveryEnabled,
      eligible: formalDeliveryEnabled,
    },
    blockers,
    readyForFormalDelivery: blockers.length === 0 && platformEligible && bundleEligible &&
      signatureEligible && permissionEligible && formalDeliveryEnabled,
  };
}
