import { filterKey, isSettings, type Settings } from '@xh/domain/filtering';

export async function readSettings(viewer: string, sourceTabId?: number): Promise<Settings> {
  const key = filterKey(viewer);
  const local: unknown = (await chrome.storage.local.get(key))[key];
  if (local === undefined) return { enabled: false, blocked: [], allowed: [] };
  if (!isSettings(local) || local.forYouMuted !== undefined) throw new Error('名单格式异常，已暂停过滤。');
  if (!local.mutePartitionId) return local;
  const value: unknown = await chrome.runtime.sendMessage({ type: 'filter.read', viewer, sourceTabId });
  if (!isSettings(value)) throw new Error('名单读取异常，已暂停过滤。');
  return value;
}
