import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { LocalCoreService } from '@xh/data-service';
import { createDesktopRecallController } from '../../apps/desktop/src/main/business/recall';
import { createMockRecallNotificationAdapter } from '../../apps/desktop/src/main/core/notifications/recall';

// Only the in-memory adapter is used. Loading Electron here would install its binary in a test worker.
vi.mock('electron', () => ({ Notification: undefined }));

it('keeps the next year query after a local hide but drops a read across an authority change', async () => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'xh-year-'));
  const now = Date.UTC(2026, 11, 31, 8);
  const scope = { partitionId: 'part_01mori', authorityEpoch: 2 };
  const ownerAccountId = 'acct_mori_101';
  // Flush the same coalesced callback as the host between starting and resolving list.
  // No sleeps: a fast and a slow Worker must both exercise this ordering.
  let pendingAuthorityRefresh = false;
  const core = new LocalCoreService({
    userDataDir,
    workerScriptPath: resolve('apps/desktop/dist/core-sqlite-worker.cjs'),
    clock: () => now, timeZone: () => 'UTC',
    onDataChanged: () => { pendingAuthorityRefresh = true; },
  });
  const controller = createDesktopRecallController({
    core,
    isCoreAvailable: () => core.isReady(),
    nowMs: () => now,
    getTimeZone: () => 'UTC',
    createToken: () => 'token_recall_mock',
    setTimer: setTimeout,
    clearTimer: clearTimeout,
    notifications: createMockRecallNotificationAdapter({ initialPermission: 'granted' }),
    onStateInvalidated: () => {},
    onNavigateFromNotificationClick: () => {},
  });
  async function readAll(querySeq: number) {
    const reading = controller.runFromWorkbench({ ...scope, op: 'list', querySeq });
    if (pendingAuthorityRefresh) {
      pendingAuthorityRefresh = false;
      await controller.notifyAuthorityChanged();
    }
    return reading;
  }
  try {
    await core.start();
    await core.ensurePartition({ ...scope, displayHandle: 'mori', stableAccountId: ownerAccountId,
      mode: 'SHARED_SQLITE', nowMs: now });
    const imported = await controller.runFromWorkbench({
      ...scope, op: 'import', querySeq: 1, ownerAccountId,
      posts: [2024, 2025].map(year => ({
        partitionId: scope.partitionId, postId: String(year), authorAccountId: ownerAccountId,
        authorHandle: 'mori', authorName: 'Mori', publishedDate: String(year) + '-12-31',
        publishedMonth: String(year) + '-12', publishedAtMs: Date.UTC(year, 11, 31, 9),
        text: 'Synthetic anniversary', isExcerpt: false, externalLinks: [],
        source: 'official_archive', updatedAtMs: now,
      })),
    });
    expect(imported).toMatchObject({ ok: true, totalCount: 2 });
    if (!imported.ok) throw new Error(imported.error);
    pendingAuthorityRefresh = false;
    const before = core.getPartitionRevision(scope.partitionId);
    const hidden = await controller.runFromWorkbench({
      ...scope, op: 'update', querySeq: 2, action: 'hidePost', postId: '2025',
      expectedRev: imported.recallRev, mutationId: 'hide_year_2025',
    });
    expect(hidden).toMatchObject({ ok: true, totalCount: 1 });
    expect(core.getPartitionRevision(scope.partitionId)).toBeGreaterThan(before);
    expect(await readAll(3)).toMatchObject({ ok: true, items: [{ postId: '2024' }] });
    core.notifyChange();
    expect(await readAll(4)).toMatchObject({ ok: false, code: 'STALE_CONTEXT' });
  } finally {
    controller.dispose();
    await core.stop();
    await rm(userDataDir, { recursive: true, force: true });
  }
});
