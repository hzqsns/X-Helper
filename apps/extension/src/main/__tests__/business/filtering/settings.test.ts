import { describe, expect, it, vi } from 'vitest';
import { patchPersonalSettings, saveSettings } from '../../../business/filtering/settings';
import type { Settings } from '@xh/domain';

const request = { type: 'filter.save', viewer: 'reader', enabled: true, blocked: '@demo', allowed: '' };
const settings = { enabled: true, blocked: ['demo', 'reader', 'except'], allowed: ['except'] };

describe('local rules', () => {
  it('normalizes, deduplicates and saves both lists in a single per-account write while preserving subscribedBlocked', async () => {
    const write = vi.fn();
    await saveSettings(
      { ...request, blocked: ' @DEMO \r\n# note\n\ndemo\nreader\n@Except', allowed: 'Except' },
      write,
    );
    expect(write).toHaveBeenCalledExactlyOnceWith('filter.v1.reader', settings);

    const writePreserved = vi.fn();
    await saveSettings(
      request,
      writePreserved,
      async () => ({ enabled: false, blocked: [], allowed: [], subscribedBlocked: ['sub_a'] }),
    );
    expect(writePreserved).toHaveBeenCalledExactlyOnceWith('filter.v1.reader', {
      enabled: true,
      blocked: ['demo'],
      allowed: [],
      subscribedBlocked: ['sub_a'],
    });
  });

  it.each([
    { viewer: '' }, { viewer: 'reader/other' }, { type: 'other' }, { enabled: 1 },
    { blocked: 'demo\n*' }, { allowed: '@demo<script>' }, { blocked: 'x'.repeat(64001) },
    { blocked: Array.from({ length: 2001 }, (_, i) => 'u' + i).join('\n') },
  ])('rejects invalid input without overwriting live rules %#', async change => {
    const write = vi.fn();
    const result = await saveSettings({ ...request, ...change }, write);
    expect(result.ok).toBe(false);
    expect(write).not.toHaveBeenCalled();
  });

  it('reports a failed storage write', async () => {
    const result = await saveSettings(request, async () => { throw Error('quota'); });
    expect(result.ok).toBe(false);
  });

  it('patches personal block/allow rules atomically, auto-enables fresh filter, and supports 1-click undo restore', async () => {
    let live: Settings | undefined = { enabled: false, blocked: [], allowed: ['alice'], subscribedBlocked: ['sub1'] };
    const read = async () => live;
    const write = async (_k: string, next: Settings) => { live = next; };

    // Add @alice (currently whitelisted) to personal block -> removes from allowed, auto-enables filter
    const added = await patchPersonalSettings(
      { type: 'filter.patchPersonal', viewer: 'mori', op: 'add_block', handle: 'alice', postId: '101' },
      read,
      write,
      'following',
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    expect(added.protectedReason).toBe('following');
    expect(live).toEqual({ enabled: true, blocked: ['alice'], allowed: [], subscribedBlocked: ['sub1'] });
    expect(added.snapshot).toEqual({ wasBlocked: false, wasAllowed: true, wasEnabled: false, autoEnabled: true });

    // Undo restores exact prior membership & disabled state when blocked becomes empty again
    const undone = await patchPersonalSettings(
      {
        type: 'filter.patchPersonal',
        viewer: 'mori',
        op: 'restore_handle',
        handle: 'alice',
        restore: added.snapshot,
      },
      read,
      write,
    );
    expect(undone.ok).toBe(true);
    expect(live).toEqual({ enabled: false, blocked: [], allowed: ['alice'], subscribedBlocked: ['sub1'] });

    // Self handle cannot be blocked or whitelisted
    const selfAttempt = await patchPersonalSettings(
      { type: 'filter.patchPersonal', viewer: 'mori', op: 'add_block', handle: 'mori', postId: '102' },
      read,
      write,
    );
    expect(selfAttempt.ok).toBe(false);
  });
});
