// Exercise the same commands through all three storage adapters, with no wall-clock or OS notifications.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { buildWorker } from '../../scripts/architecture/worker-setup.mjs';
import { chromium } from 'playwright-core';

async function verify(name, { create, call, save, search, timelineReads }) {
  const partitionId = 'part_mori';
  const identity = { partitionId, authorityEpoch: 1, stableAccountId: '12345', displayHandle: 'mori' };
  const context = {
    actorId: 'local', authRev: 1, canManage: true, canImport: true, canNotify: true,
    permissionGranted: true, nowMs: Date.parse('2026-12-31T08:59:00Z'), timeZone: 'UTC',
  };
  let seq = 0;
  const run = (params, ctx) => call(
    { partitionId, authorityEpoch: 1, querySeq: ++seq, ...params }, { ...context, ...ctx },
  );
  async function ok(params, ctx) {
    const result = await run(params, ctx);
    assert.equal(result.ok, true, name + ' ' + params.op + ' ' + result.code);
    return result;
  }

  await create(identity);
  const summary = () => ok({ op: 'summary' });
  let state = await summary();
  if (!state.timelineEnabled) {
    state = await ok({ op: 'update', action: 'enableTimeline', expectedRev: state.recallRev,
      localDate: state.localDate, mutationId: 'enable-timeline' });
  }
  const count = name === 'memory' ? 600 : 20000;
  const sameDay = 525;
  for (let index = 0; index < count; index += 200) {
    const posts = Array.from({ length: 200 }, (_, j) => {
      const i = index + j;
      const publishedDate = i < sameDay ? '2024-12-31' : '2023-06-08';
      return {
        partitionId, postId: String(6000000 + i), text: 'Synthetic post ' + i,
        authorAccountId: identity.stableAccountId, authorHandle: 'mori', authorName: 'Mori',
        publishedDate, publishedMonth: publishedDate.slice(0, 7), publishedAtMs: null,
        externalLinks: [], source: 'official_archive', isExcerpt: false, updatedAtMs: 1,
      };
    });
    const batch = {
      op: 'import', expectedRev: state.recallRev, localDate: state.localDate,
      ownerAccountId: identity.stableAccountId, confirmOwner: true, mutationId: 'batch-' + index, posts,
    };
    state = await ok(batch);
    if (!index) {
      assert.equal((await ok(batch)).recallRev, state.recallRev);
      for (const change of [{ text: 'Changed' }, { postId: '9000000' }]) {
        const altered = posts.map((p, j) => j === 100 ? { ...p, ...change } : p);
        assert.equal((await run({ ...batch, posts: altered })).ok, false);
      }
    }
  }

  const stats = await summary();
  assert.equal(stats.totalCount, sameDay);
  assert.equal(stats.items.length, 0);
  const ids = [];
  const querySeq = seq + 1;
  const first = await ok({ op: 'list', querySeq, limit: 20 });
  assert.ok(first.nextCursor);
  const nextPage = { op: 'list', querySeq, limit: 20, cursor: first.nextCursor };
  assert.equal((await run(nextPage, { nowMs: Date.parse('2027-01-01T00:01:00Z') })).ok, false);
  let page = first;
  while (true) {
    assert.ok(page.items.length && page.items.length <= 20);
    ids.push(...page.items.map(p => p.postId));
    assert.ok(ids.length <= sameDay);
    if (!page.nextCursor) break;
    page = await ok({ ...nextPage, cursor: page.nextCursor });
  }
  assert.deepEqual(ids, Array.from({ length: sameDay }, (_, i) => String(6000000 + i)));

  const hide = { op: 'update', action: 'hidePost', mutationId: 'hide-one',
    localDate: stats.localDate, expectedRev: stats.recallRev, postId: ids[0] };
  assert.equal((await run(hide, { canManage: false })).ok, false);
  const hidden = await ok(hide);
  assert.equal((await run(nextPage)).ok, false);
  await ok({ ...hide, action: 'showPost', expectedRev: hidden.recallRev, mutationId: 'restore-one' });
  assert.equal((await ok(hide)).superseded, true);
  assert.equal((await summary()).totalCount, sameDay);

  const plan = (await ok({ op: 'plan' })).plan;
  assert.equal(plan.enabled, false);
  const scheduled = await ok({ op: 'schedule', planVersion: plan.version, enabled: true, time: '09:00' });
  const tick = token => ok({ op: 'tick', planVersion: scheduled.plan.version },
    { nowMs: Date.parse('2026-12-31T09:00:00Z'), token });
  const claims = await Promise.all([tick('12345678-1234-4123-8123-123456789012'),
    tick('aaaa5678-1234-4123-8123-123456789012')]);
  assert.equal(claims.filter(r => r.notifyToken).length, 1);
  assert.equal((await tick('bbbb5678-1234-4123-8123-123456789012')).notifyToken, undefined);
  const saved = await save({
    partitionId, authorityEpoch: 1, trigger: 'manual', mutationId: 'save-excerpt',
    nowMs: context.nowMs, requestCreatedAtMs: context.nowMs,
    post: { postId: ids[0], authorHandle: 'mori', authorName: 'Mori', publishedDate: '2024-12-31',
      text: 'excerpt', isExcerpt: true, externalLinks: [] },
  });
  assert.equal(saved.ok, true);
  const find = (scope, query = 'Synthetic post 0') =>
    search({ partitionId, querySeq: ++seq, scope, query, nowMs: context.nowMs });
  assert.equal((await find('bookmarks')).items[0].text, 'Synthetic post 0');
  const before = await summary();
  const disabled = await ok({ op: 'update', action: 'disableTimeline', expectedRev: before.recallRev,
    localDate: before.localDate, mutationId: 'disable-timeline' });
  const priorReads = await timelineReads?.();
  for (const scope of ['all', 'bookmarks', 'timeline']) {
    const result = await find(scope);
    assert.deepEqual(result.items, []);
    assert.equal(result.dailyDigest[0].text, 'excerpt');
    assert.equal(result.dailyDigest[0].memoryBadges.selfTimelineMonth, undefined);
  }
  const disabledTimeline = await find('timeline', '');
  assert.deepEqual(disabledTimeline.items, []);
  assert.equal(disabledTimeline.emptyReason, 'sources_disabled');
  const month = await find('timeline', '2024-12');
  assert.equal(month.emptyReason, 'sources_disabled');
  assert.equal(month.commands.some(command => command.id === 'jump_timeline_month'), false);
  assert.equal((await find('bookmarks', 'excerpt')).items[0].text, 'excerpt');
  if (timelineReads) {
    assert.ok(priorReads > 0);
    assert.equal(await timelineReads(), priorReads, 'disabled timeline must not load archived bodies');
  }
  await ok({ op: 'update', action: 'enableTimeline', expectedRev: disabled.recallRev,
    localDate: disabled.localDate, mutationId: 'reenable-timeline' });
  assert.equal((await find('timeline')).items[0].text, 'Synthetic post 0');
  console.log('PASS', name, count, 'records, 27 ordered pages, replay and concurrent claims');
}

const imports = `
  import { createExtensionIdbProvider } from '@extension/main/core/storage/repositories';
  import { runIdbRecall } from '@extension/main/core/storage/recall';
`;
const adapter = `
  const db = createExtensionIdbProvider(backend);
  export const create = p => db.ensurePartition(p);
  export const save = p => db.bookmarkUpsert(p);
  export const search = p => db.searchPartition(p);
  export const call = (req, ctx) => runIdbRecall(backend, req, ctx);
`;
const config = contents => ({
  stdin: { contents, resolveDir: process.cwd() }, tsconfig: 'tsconfig.base.json', bundle: true,
});
const root = await mkdtemp(join(tmpdir(), 'xh-day-contract-'));
try {
  const nodeBundle = join(root, 'adapters.cjs');
  await build({
    ...config(imports + `
      import { createMemoryExtensionDbBackend } from './tests/fixtures/memory';
      export { LocalCoreService } from '@xh/data-service';
      const backend = createMemoryExtensionDbBackend();
    ` + adapter),
    platform: 'node', format: 'cjs', outfile: nodeBundle,
  });
  const lib = (await import(pathToFileURL(nodeBundle).href)).default;
  await verify('memory', lib);
  await buildWorker(root);
  const service = new lib.LocalCoreService({
    userDataDir: join(root, 'data'),
    workerScriptPath: join(root, 'core-sqlite-worker.cjs'),
  });
  try {
    await service.start();
    await verify('SQLite', {
      create: p => service.ensurePartition({ ...p, mode: 'SHARED_SQLITE' }),
      save: p => service.bookmarkUpsert(p),
      search: p => service.searchPartition(p),
      call: (req, ctx) => service.recall(req, ctx),
    });
  } finally {
    await service.stop();
  }

  const browserBundle = await build({
    ...config(imports + `
      import { createIndexedDbExtensionBackend } from '@extension/main/core/storage/idb-backend';
      const backend = createIndexedDbExtensionBackend('recall-contract');
    ` + adapter),
    platform: 'browser', format: 'iife', globalName: 'recallContract', write: false,
  });
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH ?? (process.platform === 'darwin'
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined),
    headless: true, args: ['--disable-background-networking', '--disable-sync', '--use-mock-keychain'],
  });
  try {
    const page = await browser.newPage();
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<title>Recall</title>' }));
    await page.goto('https://example.test/');
    await page.addScriptTag({ content: browserBundle.outputFiles[0].text });
    await page.evaluate(() => {
      window.timelineReads = 0;
      const original = IDBObjectStore.prototype.getAll;
      IDBObjectStore.prototype.getAll = function (...args) {
        if (this.name === 'timelines') window.timelineReads++;
        return original.apply(this, args);
      };
    });
    await verify('Chromium IDB', {
      timelineReads: () => page.evaluate(() => window.timelineReads),
      create: p => page.evaluate(input => window.recallContract.create(input), p),
      save: p => page.evaluate(input => window.recallContract.save(input), p),
      search: p => page.evaluate(input => window.recallContract.search(input), p),
      call: (req, ctx) => page.evaluate(([r, c]) => window.recallContract.call(r, c), [req, ctx]),
    });
  } finally {
    await browser.close();
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
