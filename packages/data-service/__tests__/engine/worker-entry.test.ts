import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Worker } from 'node:worker_threads';
import { expect, it } from 'vitest';

it('keeps engine internals and prototype methods out of the Worker dispatch table', async () => {
  const mediaDir = await mkdtemp(join(tmpdir(), 'xh-worker-'));
  const worker = new Worker(resolve('apps/desktop/dist/core-sqlite-worker.cjs'), {
    workerData: { mediaDir, dbPath: ':memory:' },
  });
  try {
    expect((await once(worker, 'message'))[0]).toMatchObject({ type: 'ready' });
    for (const method of ['constructor', 'toString', 'writeBookmarkRow', 'writeTimelineRecord', 'inTransaction']) {
      worker.postMessage({ method, id: 1, params: [] });
      expect((await once(worker, 'message'))[0]).toMatchObject({ ok: false, error: 'INVALID_WORKER_METHOD' });
    }
    worker.postMessage({ method: 'listPartitions', id: 2, params: [] });
    expect((await once(worker, 'message'))[0]).toMatchObject({ ok: true, result: [] });
    worker.postMessage({ method: 'listRecallPartitions', id: 3, params: [] });
    expect((await once(worker, 'message'))[0]).toMatchObject({ ok: true, result: [] });
    worker.postMessage({ method: 'getRecallHost', id: 4, params: [] });
    expect((await once(worker, 'message'))[0]).toMatchObject({ ok: true, result: undefined });
  } finally {
    await worker.terminate();
    await rm(mediaDir, { recursive: true, force: true });
  }
});
