import { afterEach, expect, it, vi } from 'vitest';
import { loadFilter, projectFilter, storeFilter } from '../../core/filter-storage';

afterEach(() => { vi.unstubAllGlobals(); });

const key = 'filter.v1.reader';
const settings = { enabled: true, blocked: ['demo'], allowed: [],
  mutePartitionId: 'part_' + crypto.randomUUID(), forYouMuted: ['orbit'] };

function mockStorage() {
  const area = () => {
    const values: Record<string, unknown> = {};
    return {
      values,
      get: async (k: string) => ({ [k]: values[k] }),
      set: vi.fn(async (changes: Record<string, unknown>) => { Object.assign(values, changes); }),
      remove: async (k: string) => { delete values[k]; },
    };
  };
  const storage = { session: area(), local: area() };
  vi.stubGlobal('chrome', { storage });
  return storage;
}

it('stores by immutable local partition, survives page reload and locks on browser session loss', async () => {
  const { local, session } = mockStorage();
  await storeFilter(key, settings, true);
  expect(local.set).toHaveBeenCalledTimes(1);
  expect(local.values[key]).not.toHaveProperty('forYouMuted');
  expect(await loadFilter(key)).toEqual(settings);
  expect(await projectFilter(key, settings)).toEqual(settings);
  local.values['filter.v1.other'] = local.values[key];
  await expect(loadFilter('filter.v1.other')).rejects.toThrow('INVALID_SCOPE');
  for (const k of Object.keys(session.values)) delete session.values[k];
  expect(await projectFilter(key, settings)).not.toHaveProperty('forYouMuted');
  await storeFilter(key, settings, false);
  expect(await projectFilter(key, settings)).not.toHaveProperty('forYouMuted');
  await storeFilter(key, settings, true);
  expect(await projectFilter(key, settings)).toEqual(settings);
  await storeFilter(key, { enabled: true, blocked: [], allowed: [] }, false);
  expect(JSON.stringify(local.values)).not.toContain('orbit');
});

it('keeps authorizations locked on failed writes and rejects unscoped injections', async () => {
  const { local, session } = mockStorage();
  local.set.mockRejectedValueOnce(new Error('quota'));
  await expect(storeFilter(key, settings, true)).rejects.toThrow('quota');
  expect(session.values).toEqual({});
  local.values[key] = settings;
  await expect(loadFilter(key)).rejects.toThrow('INVALID_FILTER');
});
