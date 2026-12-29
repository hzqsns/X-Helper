import { startNativeHostBridge } from './bridge';

// CLI entrypoint when Chrome launches `xh-native-host` directly
if (process.env.XHELPER_RUN_NATIVE_HOST_CLI === '1') {
  const originArg = process.argv[2];
  const userDataDir = process.env.XHELPER_USER_DATA_DIR ?? '';
  const allowedIds = process.env.XHELPER_ALLOWED_EXT_IDS
    ? process.env.XHELPER_ALLOWED_EXT_IDS.split(',').map(s => s.trim()).filter(Boolean)
    : undefined;

  startNativeHostBridge({
    stdin: process.stdin,
    stdout: process.stdout,
    originArg,
    allowedExtensionIds: allowedIds,
    userDataDir,
    explicitSocketPath: process.env.XHELPER_CORE_SOCK_PATH,
    onExit: code => process.exit(code),
  });
}
