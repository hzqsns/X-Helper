import { filterKey, isSettings } from '@xh/domain';
import type { Settings } from '@xh/domain';

export async function readSettings(viewer: string): Promise<Settings> {
  const key = filterKey(viewer);
  const value: unknown = (await chrome.storage.local.get(key))[key];
  if (value === undefined) return { enabled: false, blocked: [], allowed: [] };
  if (!isSettings(value)) throw new Error('名单格式异常，已暂停过滤。');
  return value;
}
