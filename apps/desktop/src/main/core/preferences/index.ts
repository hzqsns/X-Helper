import { isValidPartitionId } from '@xh/contracts';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export interface StoredDesktopPreferences {
  version: 1;
  theme: 'light' | 'dark';
  shortcut: string;
  selectedPartitionId: string | null;
  launchAtLogin: boolean;
  simulatedPairingState: 'unpaired_sample' | 'paired_simulated_idle';
}

export const DEFAULT_DESKTOP_PREFERENCES: StoredDesktopPreferences = {
  version: 1,
  theme: 'light',
  shortcut: 'Alt+Shift+Space',
  selectedPartitionId: null,
  launchAtLogin: false,
  simulatedPairingState: 'unpaired_sample',
};

function sanitizePreferences(raw: unknown): StoredDesktopPreferences {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_DESKTOP_PREFERENCES };
  const obj = raw as Partial<StoredDesktopPreferences>;
  const theme = obj.theme === 'dark' ? 'dark' : 'light';
  const shortcut =
    typeof obj.shortcut === 'string' && /^[\w+]{3,40}$/.test(obj.shortcut.trim())
      ? obj.shortcut.trim()
      : DEFAULT_DESKTOP_PREFERENCES.shortcut;
  const selectedPartitionId =
    obj.selectedPartitionId === null ||
    isValidPartitionId(obj.selectedPartitionId)
      ? obj.selectedPartitionId
      : DEFAULT_DESKTOP_PREFERENCES.selectedPartitionId;
  const launchAtLogin = typeof obj.launchAtLogin === 'boolean' ? obj.launchAtLogin : false;
  const simulatedPairingState =
    obj.simulatedPairingState === 'paired_simulated_idle'
      ? 'paired_simulated_idle'
      : 'unpaired_sample';

  return {
    version: 1,
    theme,
    shortcut,
    selectedPartitionId,
    launchAtLogin,
    simulatedPairingState,
  };
}

export async function loadDesktopPreferences(userDataDir: string): Promise<StoredDesktopPreferences> {
  const filePath = join(userDataDir, 'preferences.json');
  try {
    const raw = await readFile(filePath, 'utf8');
    return sanitizePreferences(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_DESKTOP_PREFERENCES };
  }
}

export async function saveDesktopPreferencesAtomic(
  userDataDir: string,
  prefs: StoredDesktopPreferences,
): Promise<StoredDesktopPreferences> {
  const clean = sanitizePreferences(prefs);
  const filePath = join(userDataDir, 'preferences.json');
  const tmpPath = join(userDataDir, 'preferences.json.' + randomUUID() + '.tmp');
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(tmpPath, JSON.stringify(clean, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  await rename(tmpPath, filePath);
  return clean;
}

// Apply each patch to the last successful write inside the queue, including toggles.
export function preferenceWriter(userDataDir: string, read: () => StoredDesktopPreferences,
  publish: (prefs: StoredDesktopPreferences) => void) {
  let pending = Promise.resolve();
  return (patch: (prefs: StoredDesktopPreferences) => Partial<StoredDesktopPreferences>) => {
    const next = pending.then(async () => {
      const prev = read();
      const saved = await saveDesktopPreferencesAtomic(userDataDir, { ...prev, ...patch(prev) });
      publish(saved);
    });
    pending = next.catch(() => {});
    return next;
  };
}
