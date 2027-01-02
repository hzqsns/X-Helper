#!/usr/bin/env node
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectMacNotificationPreflight } from '../../apps/desktop/src/main/core/notifications/macos-preflight.ts';

function printUsage(stream = process.stderr) {
  stream.write(
    [
      'X-Helper F05 macOS Notification Read-Only Preflight',
      '',
      'Usage:',
      '  node scripts/acceptance/recall-macos.mjs --app <explicit-path-to-App.app> [--json]',
      '  node scripts/acceptance/recall-macos.mjs <explicit-path-to-App.app> [--json]',
      '',
      'Safety guarantees:',
      '  - Strictly read-only inspection of the explicitly specified .app bundle.',
      '  - Never requests OS notification permission, sends notifications, touches Keychain,',
      '    scans personal directories, signs, packages, or modifies system state.',
      '  - Never treats OS notification support (Notification.isSupported) as permission granted.',
      '',
    ].join('\n'),
  );
}

export function parseCliArgs(argv) {
  let appPath = null;
  let json = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--app') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        return { error: 'Missing value after --app' };
      }
      if (appPath !== null) {
        return { error: 'Specify only one .app path' };
      }
      appPath = next;
      i += 1;
    } else if (arg.startsWith('--app=')) {
      if (appPath !== null) {
        return { error: 'Specify only one .app path' };
      }
      appPath = arg.slice('--app='.length);
    } else if (arg.startsWith('-')) {
      return { error: `Unknown flag: ${arg}` };
    } else {
      if (appPath !== null) {
        return { error: 'Specify only one .app path' };
      }
      appPath = arg;
    }
  }

  return { appPath, json, help, error: null };
}

// A read-only inspector cannot attest to the app's live notification rights.
// Keep both runtime gates closed unless verified in the actual packaged host.
export function runMacRecallPreflight(rawAppPath) {
  if (!rawAppPath?.trim()) throw new Error('An explicit .app path is required');
  return inspectMacNotificationPreflight({ appBundlePath: resolve(rawAppPath) });
}

function formatHumanReport(report) {
  const mark = ok => (ok ? 'PASS' : 'BLOCKED');
  const lines = [
    `[X-Helper F05 macOS Notification Preflight] target=${report.bundleName ?? '<invalid>'}`,
    `1. Platform & Session : ${mark(report.platform.eligible)} (platform=${report.platform.current}, arch=${report.platform.arch}, node=${process.versions.node}, interactive=${report.platform.interactiveSessionLikely})`,
    `2. App Bundle & ASAR  : ${mark(report.bundle.eligible)} (id=${report.bundle.bundleIdentifier ?? 'none'}, type=${report.bundle.packageType ?? 'none'}, execOk=${report.bundle.executableModeOk}, asar=${report.bundle.asarFound}, sqliteWorker=${report.bundle.sqliteWorkerFound})`,
    `3. Code Signature     : ${mark(report.signature.eligible)} (unsigned=${report.signature.isUnsigned}, adhoc=${report.signature.isAdhoc}, team=${report.signature.teamIdentifier ?? 'none'}, authorities=${report.signature.authorityCount}, strictVerify=${report.signature.strictVerifyPassed})`,
    `4. OS Permission API  : ${mark(report.permission.eligible)} (nativeNonSendingApi=${report.permission.nativePermissionApiAvailable}, status=${report.permission.authorizationStatus}, systemSupportImpliesPermission=false)`,
    `5. Release Gate       : ${!report.releaseGate.formalDeliveryEnabled ? 'CLOSED (expected fail-closed default)' : 'OPEN'}`,
    `Result                : ${report.readyForFormalDelivery ? 'READY_FOR_FORMAL_DELIVERY' : 'FAIL_CLOSED_NOT_READY'}`,
    `Blockers              : ${report.blockers.length > 0 ? report.blockers.join(', ') : 'none'}`,
  ];
  return lines.join('\n') + '\n';
}

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help) {
    printUsage(process.stdout);
    process.exitCode = 0;
    return;
  }
  if (parsed.error || !parsed.appPath) {
    if (parsed.error) {
      process.stderr.write(`Error: ${parsed.error}\n\n`);
    } else {
      process.stderr.write('Error: Explicit .app bundle path is required.\n\n');
    }
    printUsage(process.stderr);
    process.exitCode = 2;
    return;
  }

  const report = await runMacRecallPreflight(parsed.appPath);
  if (parsed.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    process.stdout.write(formatHumanReport(report));
  }
  process.exitCode = report.readyForFormalDelivery ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
