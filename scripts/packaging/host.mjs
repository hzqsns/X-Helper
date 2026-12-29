import { registration, userData } from './registration.mjs';

if (process.argv[2] === 'install' || process.argv[2] === 'remove') {
  registration(import.meta.dirname, process.argv[2], process.argv[3]);
} else {
  const id = registration(import.meta.dirname, 'verify');
  delete process.env.XHELPER_CORE_SOCK_PATH;
  process.env.XHELPER_USER_DATA_DIR = userData;
  process.env.XHELPER_ALLOWED_EXT_IDS = id;
  process.env.XHELPER_RUN_NATIVE_HOST_CLI = '1';
  await import('./xh-native-host.cjs');
}
