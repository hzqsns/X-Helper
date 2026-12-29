import { it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { LocalCoreService } from '@xh/data-service';
import { createExtensionIdbProvider } from '@extension/main/core/storage/repositories';
import { createMemoryExtensionDbBackend } from '../fixtures/memory';
import { createHash } from 'node:crypto';
import { generationContract, scopedCategorySearchContract, verifiedMediaContract } from './generation';

it('runs generation and search against the memory adapter', async () => {
  const db = createExtensionIdbProvider(createMemoryExtensionDbBackend());
  await generationContract(db);
  await scopedCategorySearchContract(db);
});

it('runs generation and search against the locked SQLite worker', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xh-contract-'));
  const service = new LocalCoreService({ userDataDir: dir, workerScriptPath: resolve('apps/desktop/dist/core-sqlite-worker.cjs') });
  try {
    await service.start();
    await generationContract(service);
    await scopedCategorySearchContract(service);
    const bytes = Buffer.from('synthetic');
    await verifiedMediaContract(service, createHash('sha256').update(bytes).digest('hex'), async target => {
      const stored = await service.storeMediaAsset({ ...target, ext: 'png', tier: 'full', bytesBase64: bytes.toString('base64') });
      if (!stored.ok) throw Error(stored.code);
    });
  } finally {
    await Promise.all([service.stop(), service.stop()]);
    await rm(dir, { recursive: true, force: true });
  }
});
