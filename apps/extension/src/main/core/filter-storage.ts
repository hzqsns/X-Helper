import { isSettings, type Settings } from '@xh/domain/filtering';

const scopedKey = (partition: string) => 'filter.mutes.' + partition;

// A profile link identifies the current username, not a durable X account. Keep
// author lists under a random local partition, with a separate session binding.
export async function loadFilter(key: string): Promise<Settings | undefined> {
  const raw: unknown = (await chrome.storage.local.get(key))[key];
  if (raw === undefined) return undefined;
  if (!isSettings(raw) || raw.forYouMuted !== undefined) throw Error('INVALID_FILTER');
  if (!raw.mutePartitionId) return raw;
  const scope = scopedKey(raw.mutePartitionId);
  const saved = (await chrome.storage.local.get(scope))[scope];
  if (!saved || typeof saved !== 'object' || !('owner' in saved) || saved.owner !== key ||
      !('authors' in saved) || !Array.isArray(saved.authors)) throw Error('INVALID_SCOPE');
  const combined = { ...raw, forYouMuted: saved.authors };
  if (!isSettings(combined)) throw Error('INVALID_SCOPE');
  return combined;
}

export async function isBound(key: string, partition: string) {
  const scope = scopedKey(partition);
  return (await chrome.storage.session.get(scope))[scope] === key;
}

export async function projectFilter(key: string, settings: Settings): Promise<Settings> {
  if (!settings.mutePartitionId || await isBound(key, settings.mutePartitionId)) return settings;
  const locked = { ...settings };
  delete locked.forYouMuted;
  return locked;
}

// Called only inside the serialized mutation queue. A local write changes the
// revision and the scoped authors together, so tabs can reload on one key.
export async function storeFilter(key: string, settings: Settings, activate: boolean, previous?: Settings) {
  const { forYouMuted, ...base } = settings;
  const changes: Record<string, unknown> = { [key]: base };
  const old = previous ?? await loadFilter(key);
  const partition = settings.mutePartitionId;
  const retired = old?.mutePartitionId && old.mutePartitionId !== partition ? scopedKey(old.mutePartitionId) : null;
  if (retired) changes[retired] = { owner: key, authors: [] };
  if (partition) changes[scopedKey(partition)] = { owner: key, authors: forYouMuted };
  const grant = partition && activate && !(await isBound(key, partition)) ? scopedKey(partition) : null;
  if (grant) await chrome.storage.session.set({ [grant]: key });
  try {
    await chrome.storage.local.set(changes);
  } catch (error) {
    if (grant) await chrome.storage.session.remove(grant);
    throw error;
  }
  // A failed cleanup can leave an empty record only. Keep the session binding
  // for a possible undo. New rules always receive a new random id.
  if (retired) await chrome.storage.local.remove(retired).catch(() => {});
}
