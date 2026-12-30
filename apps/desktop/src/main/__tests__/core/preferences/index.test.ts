import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { preferenceWriter, DEFAULT_DESKTOP_PREFERENCES, loadDesktopPreferences, saveDesktopPreferencesAtomic } from '../../../core/preferences/index';

  it('persists preferences atomically and recovers cleanly from corrupted JSON', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xh-prefs-test-'));
    try {
      const initial = await loadDesktopPreferences(dir);
      expect(initial).toEqual(DEFAULT_DESKTOP_PREFERENCES);

      await saveDesktopPreferencesAtomic(dir, {
        ...initial,
        theme: 'dark',
        shortcut: 'CommandOrControl+Shift+K',
        selectedPartitionId: 'part_02work',
      });
      const reloaded = await loadDesktopPreferences(dir);
      expect(reloaded.theme).toBe('dark');
      expect(reloaded.shortcut).toBe('CommandOrControl+Shift+K');
      expect(reloaded.selectedPartitionId).toBe('part_02work');

      // Corrupt JSON -> falls back to safe defaults without crashing
      await writeFile(join(dir, 'preferences.json'), '{bad json!!', 'utf8');
      const fallback = await loadDesktopPreferences(dir);
      expect(fallback).toEqual(DEFAULT_DESKTOP_PREFERENCES);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

it('serializes concurrent patches, preserving long valid partition ids', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xh-prefs-test-'));
  try {
    let prefs = { ...DEFAULT_DESKTOP_PREFERENCES };
    const write = preferenceWriter(dir, () => prefs, next => { prefs = next; });
    const selectedPartitionId = 'part_' + 'a'.repeat(40);
    await Promise.all([write(() => ({ selectedPartitionId })), write(() => ({ theme: 'dark' }))]);
    expect(await loadDesktopPreferences(dir)).toMatchObject({ selectedPartitionId, theme: 'dark' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
