/* global NATIVE_PROBE */
import { createExtensionRecallPort } from '../../apps/extension/src/renderer/runtime/recall';
import { createIndexedDbExtensionBackend } from '../../apps/extension/src/main/core/storage/idb-backend';
import { createExtensionIdbProvider } from '../../apps/extension/src/main/core/storage/repositories';
import { getIdbRecallHost, runIdbRecall } from '../../apps/extension/src/main/core/storage/recall';
import { RECALL_ALARM_NAME } from '../../apps/extension/src/main/core/recall-delivery';

const db = createIndexedDbExtensionBackend();
const port = createExtensionRecallPort();
const partitionId = 'part_01mori';
const base = { partitionId, authorityEpoch: 1 };
const context = () => ({
  nowMs: Date.now(), timeZone: 'UTC', canManage: true, canImport: true,
  canNotify: true, actorId: 'fixture', authRev: 1,
});

if (NATIVE_PROBE && !location.search) {
  const trigger = document.createElement('button');
  trigger.id = 'approve-test';
  trigger.textContent = '测试一次本机通知';
  document.body.prepend(trigger);
  trigger.onclick = async () => {
    document.body.dataset.requested = String(await port.requestPermission());
  };
}

async function schedule() {
  const nowMs = Date.now();
  // Use the real clock on both sides. Avoid the minute boundary during setup.
  const when = Math.ceil((nowMs + 12000) / 60000) * 60000;
  const date = new Date(when);
  const publishedDate = '2020-' + date.toISOString().slice(5, 10);
  const idb = createExtensionIdbProvider(db);
  await idb.ensurePartition({ partitionId, displayHandle: 'mori', stableAccountId: '88001', nowMs });
  const post = {
    partitionId, postId: '501', authorHandle: 'mori', authorName: 'Mori', authorAccountId: '88001',
    publishedDate, publishedMonth: publishedDate.slice(0, 7),
    publishedAtMs: Date.parse(publishedDate + 'T10:00:00Z'), text: 'PRIVATE_TEST_SENTINEL',
    isExcerpt: false, externalLinks: [], source: 'official_archive', updatedAtMs: nowMs,
  };
  const result = await runIdbRecall(db, {
    ...base, querySeq: 1, op: 'import', ownerAccountId: '88001', confirmOwner: true,
    posts: [post], mutationId: crypto.randomUUID(),
  }, context());
  if (!result.ok) throw Error('import ' + result.error);
  const plan = await port.run({ ...base, querySeq: 2, op: 'plan' });
  if (!plan.ok || !plan.plan) throw Error('plan ' + plan.error);
  const scheduled = await port.run({
    ...base, querySeq: 3, op: 'schedule', enabled: true, time: date.toISOString().slice(11, 16),
    planVersion: plan.plan.version, mutationId: crypto.randomUUID(),
  });
  if (!scheduled.ok) throw Error('schedule ' + scheduled.error);
  const alarm = await chrome.alarms.get(RECALL_ALARM_NAME);
  // Merely inspecting an inactive account must not clear the browser's
  // single host-wide alarm for the account selected above.
  const other = 'part_02alice';
  await idb.ensurePartition({ partitionId: other, displayHandle: 'alice', stableAccountId: '88002', nowMs });
  const viewed = await port.run({ ...base, partitionId: other, querySeq: 4, op: 'plan' });
  if (!viewed.ok || viewed.plan?.enabled !== false || !viewed.plan.otherPartition) {
    throw Error('Expected an inactive account with a plan elsewhere');
  }
  const retained = await chrome.alarms.get(RECALL_ALARM_NAME);
  return {
    enabled: scheduled.plan?.enabled, exactTime: alarm?.scheduledTime === when,
    retainedAfterAccountSwitch: retained?.scheduledTime === when,
  };
}

async function snapshot() {
  const flags = await chrome.storage.local.get([
    'calls', 'redacted', 'accepted', 'alarmFired', 'clicked', 'withdrawn',
  ]);
  const host = await getIdbRecallHost(db);
  const summary = await runIdbRecall(db, { ...base, op: 'summary', querySeq: 5 }, context());
  return {
    ...flags, delivery: host?.delivery?.state, clickable: !!host?.clickToken, enabled: host?.enabled,
    alarm: !!(await chrome.alarms.get(RECALL_ALARM_NAME)), seen: summary.ok ? summary.seen : null,
  };
}

window.probe = {
  schedule, snapshot,
  permission: () => chrome.runtime.sendMessage({ type: 'recall.permissionState' }),
  wake: () => chrome.runtime.sendMessage({ type: 'recall.wake' }),
  revoke: () => NATIVE_PROBE
    ? chrome.permissions.remove({ permissions: ['notifications'] })
    : chrome.storage.local.set({ denied: true }),
};
