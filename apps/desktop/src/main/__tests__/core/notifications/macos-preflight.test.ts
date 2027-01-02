import { afterEach, describe, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EXPECTED_MAC_BUNDLE_ID,
  defaultVerifyMacCodeSignature,
  extractMacLaunchNotificationToken,
  inspectMacNotificationPreflight,
  parseCodesignDisplayOutput,
  parseInfoPlistXml,
  resolveMacAppBundlePath,
  type ReadOnlyCommandRunner,
} from '../../../core/notifications/macos-preflight';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function buildInfoPlistXml(params: {
  bundleId?: string;
  executable?: string;
  packageType?: string;
  version?: string;
} = {}): string {
  const bundleId = params.bundleId ?? EXPECTED_MAC_BUNDLE_ID;
  const executable = params.executable ?? 'X-Helper';
  const packageType = params.packageType ?? 'APPL';
  const version = params.version ?? '0.1.0';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>${bundleId}</string>
  <key>CFBundleExecutable</key>
  <string>${executable}</string>
  <key>CFBundlePackageType</key>
  <string>${packageType}</string>
  <key>CFBundleShortVersionString</key>
  <string>${version}</string>
</dict>
</plist>
`;
}

async function createSyntheticAppBundle(options: {
  bundleId?: string;
  executable?: string;
  packageType?: string;
  executableMode?: number;
  includeAsar?: boolean;
  includeSqliteWorker?: boolean;
} = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'xh-mac-preflight-'));
  tempDirs.push(root);
  const appDir = join(root, 'X-Helper.app');
  const execName = options.executable ?? 'X-Helper';
  await mkdir(join(appDir, 'Contents', 'MacOS'), { recursive: true });
  await mkdir(join(appDir, 'Contents', 'Resources', 'app.asar.unpacked'), { recursive: true });

  await writeFile(
    join(appDir, 'Contents', 'Info.plist'),
    buildInfoPlistXml({
      bundleId: options.bundleId,
      executable: execName,
      packageType: options.packageType,
    }),
    'utf8',
  );

  const binPath = join(appDir, 'Contents', 'MacOS', execName);
  await writeFile(binPath, '#!/bin/sh\nexit 0\n', 'utf8');
  await chmod(binPath, options.executableMode ?? 0o755);

  if (options.includeAsar ?? true) {
    await writeFile(join(appDir, 'Contents', 'Resources', 'app.asar'), 'synthetic-asar', 'utf8');
  }
  if (options.includeSqliteWorker ?? true) {
    await writeFile(
      join(appDir, 'Contents', 'Resources', 'app.asar.unpacked', 'core-sqlite-worker.cjs'),
      '// synthetic worker\n',
      'utf8',
    );
  }
  return appDir;
}

function makeSignedCodesignRunner(params: {
  displayOk?: boolean;
  displayStderr?: string;
  verifyOk?: boolean;
  verifyStderr?: string;
}): { runner: ReadOnlyCommandRunner; calls: Array<{ command: string; args: readonly string[] }> } {
  const calls: Array<{ command: string; args: readonly string[] }> = [];
  const runner: ReadOnlyCommandRunner = async (command, args) => {
    calls.push({ command, args });
    if (args.includes('-dv')) {
      return {
        ok: params.displayOk ?? true,
        code: (params.displayOk ?? true) ? 0 : 1,
        stdout: '',
        stderr:
          params.displayStderr ??
          [
            'Identifier=org.xhelper.desktop',
            'Format=app bundle with Mach-O universal (arm64)',
            'CodeDirectory v=20500 size=1024 flags=0x10000(runtime) hashes=20+7 location=embedded',
            'Signature size=9048',
            'Authority=Developer ID Application: Example Corp (TEAM123456)',
            'Authority=Developer ID Certification Authority',
            'Authority=Apple Root CA',
            'TeamIdentifier=TEAM123456',
          ].join('\n'),
      };
    }
    if (args.includes('--verify')) {
      return {
        ok: params.verifyOk ?? true,
        code: (params.verifyOk ?? true) ? 0 : 1,
        stdout: '',
        stderr: params.verifyStderr ?? '',
      };
    }
    return { ok: false, code: 1, stdout: '', stderr: 'unexpected command' };
  };
  return { runner, calls };
}

describe('macOS notification bundle & signature preflight (F05 macOS acceptance)', () => {
  it('resolves valid packaged .app bundle paths and rejects bare or malformed executable paths', () => {
    expect(resolveMacAppBundlePath('/Applications/X-Helper.app/Contents/MacOS/X-Helper')).toBe(
      '/Applications/X-Helper.app',
    );
    expect(resolveMacAppBundlePath('/usr/local/bin/electron')).toBeNull();
    expect(resolveMacAppBundlePath('/Applications/X-Helper.app/Contents/MacOS/sub/helper')).toBeNull();
    expect(resolveMacAppBundlePath('/Applications/X-Helper.app/Contents/MacOS/')).toBeNull();
    expect(resolveMacAppBundlePath('/.app/Contents/MacOS/X-Helper')).toBeNull();
  });

  it('extracts only opaque launch notification tokens and rejects partition IDs or handles', () => {
    expect(
      extractMacLaunchNotificationToken({
        identifier: '9f8c7b6a5d4e3c2b1a009988',
        actionIdentifier: 'com.apple.UNNotificationDefaultActionIdentifier',
      }),
    ).toBe('9f8c7b6a5d4e3c2b1a009988');
    expect(extractMacLaunchNotificationToken({ identifier: 'part_01mori_secret' })).toBeNull();
    expect(extractMacLaunchNotificationToken({ identifier: '@mori_123456' })).toBeNull();
    expect(extractMacLaunchNotificationToken({ identifier: 'short' })).toBeNull();
    expect(extractMacLaunchNotificationToken(null)).toBeNull();
  });

  it('parses Info.plist XML and codesign display metadata accurately', () => {
    const plist = parseInfoPlistXml(buildInfoPlistXml());
    expect(plist).toEqual({
      bundleIdentifier: 'org.xhelper.desktop',
      executableName: 'X-Helper',
      packageType: 'APPL',
      shortVersion: '0.1.0',
    });

    const adhoc = parseCodesignDisplayOutput(
      'Identifier=org.xhelper.desktop\nCodeDirectory v=20400 flags=0x2(adhoc)\nSignature=adhoc\nTeamIdentifier=not set\n',
    );
    expect(adhoc.isAdhoc).toBe(true);
    expect(adhoc.isAppleDeveloperSigned).toBe(false);

    const selfSignedNoTeam = parseCodesignDisplayOutput(
      'Identifier=org.xhelper.desktop\nAuthority=Local Self Signed\nTeamIdentifier=not set\n',
    );
    expect(selfSignedNoTeam.isAppleDeveloperSigned).toBe(false);
  });

  it('verifies real bundle structure, matching identifier, non-adhoc Apple Team/Authority, AND strict cryptographic seal without touching Keychain', async () => {
    const appDir = await createSyntheticAppBundle();

    // 1. Valid Apple signature + passing codesign --verify --deep --strict -> true
    const okSig = makeSignedCodesignRunner({ displayOk: true, verifyOk: true });
    expect(
      await defaultVerifyMacCodeSignature(appDir, {
        platform: 'darwin',
        expectedBundleId: EXPECTED_MAC_BUNDLE_ID,
        execCommand: okSig.runner,
      }),
    ).toBe(true);
    expect(okSig.calls.every(c => c.command === '/usr/bin/codesign')).toBe(true);

    // 2. Display header has Authority+Team, but strict cryptographic verification fails (tampered bundle) -> false
    const tamperedSig = makeSignedCodesignRunner({
      displayOk: true,
      verifyOk: false,
      verifyStderr: 'a sealed resource is missing or invalid',
    });
    expect(
      await defaultVerifyMacCodeSignature(appDir, {
        platform: 'darwin',
        execCommand: tamperedSig.runner,
      }),
    ).toBe(false);

    // 3. Ad-hoc signature (current default packaging identity: '-') -> false
    const adhocSig = makeSignedCodesignRunner({
      displayOk: true,
      displayStderr: 'Identifier=org.xhelper.desktop\nSignature=adhoc\nTeamIdentifier=not set\n',
    });
    expect(
      await defaultVerifyMacCodeSignature(appDir, {
        platform: 'darwin',
        execCommand: adhocSig.runner,
      }),
    ).toBe(false);

    // 4. Signed for a different bundle identifier than Info.plist -> false
    const wrongIdSig = makeSignedCodesignRunner({
      displayOk: true,
      displayStderr: [
        'Identifier=org.other.app',
        'Authority=Developer ID Application: Example Corp (TEAM123456)',
        'TeamIdentifier=TEAM123456',
      ].join('\n'),
    });
    expect(
      await defaultVerifyMacCodeSignature(appDir, {
        platform: 'darwin',
        execCommand: wrongIdSig.runner,
      }),
    ).toBe(false);

    // 5. Symlinked .app bundle is rejected
    const linkDir = join(tmpdir(), `xh-mac-symlink-${Date.now()}.app`);
    await symlink(appDir, linkDir);
    tempDirs.push(linkDir);
    expect(
      await defaultVerifyMacCodeSignature(linkDir, {
        platform: 'darwin',
        execCommand: okSig.runner,
      }),
    ).toBe(false);
  });

  it('never equates OS notification support with authorization and reports all preflight blockers cleanly without leaking absolute paths', async () => {
    const appDir = await createSyntheticAppBundle();
    const adhocSig = makeSignedCodesignRunner({
      displayOk: true,
      displayStderr: 'Identifier=org.xhelper.desktop\nSignature=adhoc\nTeamIdentifier=not set\n',
    });

    // Current baseline state: ad-hoc package + Notification.isSupported()=true + no native permission API + closed gate
    const adhocReport = await inspectMacNotificationPreflight({
      appBundlePath: appDir,
      platform: 'darwin',
      arch: 'arm64',
      env: { TERM_PROGRAM: 'Apple_Terminal' },
      systemNotificationSupported: true,
      nativePermissionApiAvailable: false,
      formalDeliveryEnabled: false,
      execCommand: adhocSig.runner,
    });
    expect(adhocReport.bundleName).toBe('X-Helper.app');
    expect(JSON.stringify(adhocReport)).not.toContain(appDir);
    expect(adhocReport.bundle.eligible).toBe(true);
    expect(adhocReport.signature.isAdhoc).toBe(true);
    expect(adhocReport.signature.strictVerifyPassed).toBe(true);
    expect(adhocReport.signature.eligible).toBe(false);
    expect(adhocReport.permission.systemNotificationSupported).toBe(true);
    expect(adhocReport.permission.systemSupportImpliesPermission).toBe(false);
    expect(adhocReport.permission.eligible).toBe(false);
    expect(adhocReport.readyForFormalDelivery).toBe(false);
    expect(adhocReport.blockers).toEqual([
      'ADHOC_SIGNATURE',
      'MISSING_NATIVE_PERMISSION_API',
      'RELEASE_GATE_DISABLED',
    ]);

    // Even with a valid Apple Developer signature & open gate, unknown/missing permission STILL blocks delivery
    const validSig = makeSignedCodesignRunner({ displayOk: true, verifyOk: true });
    const unknownPermReport = await inspectMacNotificationPreflight({
      appBundlePath: appDir,
      platform: 'darwin',
      arch: 'arm64',
      env: { TERM_PROGRAM: 'Apple_Terminal' },
      systemNotificationSupported: true,
      nativePermissionApiAvailable: true,
      authorizationStatus: 'unknown',
      formalDeliveryEnabled: true,
      execCommand: validSig.runner,
    });
    expect(unknownPermReport.signature.eligible).toBe(true);
    expect(unknownPermReport.readyForFormalDelivery).toBe(false);
    expect(unknownPermReport.blockers).toEqual(['PERMISSION_NOT_GRANTED']);

    // Ready ONLY when all 5 gates (platform, packaged bundle, verified Apple signature, native granted permission, release gate) pass
    const readyReport = await inspectMacNotificationPreflight({
      appBundlePath: appDir,
      platform: 'darwin',
      arch: 'arm64',
      env: { TERM_PROGRAM: 'Apple_Terminal' },
      systemNotificationSupported: true,
      nativePermissionApiAvailable: true,
      authorizationStatus: 'granted',
      formalDeliveryEnabled: true,
      execCommand: validSig.runner,
    });
    expect(readyReport.readyForFormalDelivery).toBe(true);
    expect(readyReport.blockers).toEqual([]);
    const unsupported = await inspectMacNotificationPreflight({
      appBundlePath: appDir, platform: 'darwin', env: { TERM_PROGRAM: 'Apple_Terminal' },
      systemNotificationSupported: false, nativePermissionApiAvailable: true,
      authorizationStatus: 'granted', formalDeliveryEnabled: true, execCommand: validSig.runner,
    });
    expect(unsupported.readyForFormalDelivery).toBe(false);
    expect(unsupported.blockers).toContain('NOTIFICATIONS_UNSUPPORTED');
  });
});
