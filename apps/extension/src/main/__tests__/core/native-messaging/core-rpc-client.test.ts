import { describe, expect, it } from 'vitest';
import {
  createSharedCoreRpcClient,
  type NativeMessagingPortLike,
} from '../../../core/native-messaging/core-rpc-client';
import type { AuthRequestToken, OpenRefCardPayload } from '@xh/contracts';

const AUTH: AuthRequestToken = {
  pairingId: 'pair_test_1',
  partitionId: 'part_01mori',
  sessionEpoch: 1,
  authRev: 1,
};

const PAYLOAD: OpenRefCardPayload = {
  partitionId: 'part_01mori',
  reqId: 'ref_expected_req_01',
  sourceViewer: 'mori',
  displayedPost: {
    postId: '1001',
    authorHandle: 'linmo_dev',
    authorName: '林默',
    publishedDate: '2026-12-28',
    text: '严格回执校验测试',
    isExcerpt: false,
    externalLinks: [],
  },
};

function createResponderPort(buildData: () => unknown): NativeMessagingPortLike {
  const listeners = new Set<(msg: unknown) => void>();
  return {
    postMessage(msg: unknown) {
      const transportReqId = (msg as { reqId: string }).reqId;
      queueMicrotask(() => {
        const data = buildData();
        const frame =
          data === '__OMIT_DATA__'
            ? { reqId: transportReqId, ok: true }
            : { reqId: transportReqId, ok: true, data };
        for (const fn of listeners) fn(frame);
      });
    },
    disconnect() {},
    onMessage(fn) {
      listeners.add(fn);
    },
    onDisconnect() {},
  };
}

it('never confirms a shared recall write from a partial, misrouted or stale success frame', async () => {
  const request = { op: 'update', partitionId: AUTH.partitionId, authorityEpoch: 2, querySeq: 3,
    action: 'seen', mutationId: 'mut_seen_1' } as const;
  const base = { ok: true, partitionId: request.partitionId, querySeq: 3, authorityEpoch: 2, recallRev: 4 };
  for (const data of ['__OMIT_DATA__', { ok: true }, { ...base, partitionId: 'part_other' },
    { ...base, querySeq: 1 }, { ...base, authorityEpoch: 1 }, { ...base, recallRev: -1 }]) {
    const client = createSharedCoreRpcClient({ connectNative: () => createResponderPort(() => data) });
    expect(await client.recall(AUTH, request)).toMatchObject({ ok: false, code: 'TIMEOUT_UNCONFIRMED' });
    client.disconnectNow();
  }
});

describe('shared bookmark receipts', () => {
  const request = { partitionId: AUTH.partitionId, authorityEpoch: 2, mutationId: 'mut_1', requestCreatedAtMs: 123 };
  const write = { ...request, trigger: 'manual' as const, post: PAYLOAD.displayedPost };
  const target = { postId: write.post.postId, saveId: 'save_1' };
  const saved = { ...target, ok: true, status: 'unread', updatedRev: 1 };
  const applied = { ...target, partitionId: AUTH.partitionId, mutationId: request.mutationId };
  const uncertain = { ok: false, code: 'TIMEOUT_UNCONFIRMED' };

  it('rejects incomplete and mismatched upserts, including restoration of the deleted generation', async () => {
    for (const data of ['__OMIT_DATA__', {}, { ...saved, postId: '1002' }, { ...saved, saveId: '' },
      { ...saved, status: 'unknown' }, { ...saved, updatedRev: -1 }, { ...saved, superseded: 'false' },
      { ...saved, mutationId: 'other' }, { ...saved, partitionId: 'part_other' }]) {
      const client = createSharedCoreRpcClient({ connectNative: () => createResponderPort(() => data) });
      expect(await client.bookmarkUpsert(AUTH, write)).toMatchObject(uncertain);
      client.disconnectNow();
    }
    const client = createSharedCoreRpcClient({ connectNative: () => createResponderPort(() => saved) });
    expect(await client.bookmarkUpsert(AUTH, write)).toEqual(saved);
    expect(await client.bookmarkUpsert(AUTH, { ...write, clearTombstone: true, deletedSaveId: target.saveId }))
      .toMatchObject(uncertain);
    client.disconnectNow();
  });

  it('does not acknowledge another status or deleted generation and accepts valid superseded replays', async () => {
    const status = { ...saved, cancelledReminders: 0 };
    const removed = { ok: true, deletedSaveId: target.saveId, postId: target.postId, deletedAtMs: 456 };
    const replies = [status, { ...removed, deletedSaveId: 'other' }, { ...status, superseded: true }, removed];
    const client = createSharedCoreRpcClient({ connectNative: () => createResponderPort(() => replies.shift()) });
    expect(await client.bookmarkUpdateState(AUTH, { ...request, ...target, status: 'read' })).toMatchObject(uncertain);
    expect(await client.bookmarkDelete(AUTH, { ...request, ...target })).toMatchObject(uncertain);
    expect(await client.bookmarkUpdateState(AUTH, { ...request, ...target, status: 'unread' }))
      .toMatchObject({ ok: true, superseded: true });
    expect(await client.bookmarkDelete(AUTH, { ...request, ...target })).toEqual(removed);
    client.disconnectNow();
  });

  it('requires explicit absence or a matching receipt and accepts pre-operation and deletion receipts', async () => {
    const legacy = { ...applied, status: 'read', updatedRev: 2 };
    for (const data of ['__OMIT_DATA__', {}, { applied: false }, { applied },
      { applied: { ...legacy, mutationId: 'other' } }, { applied: { ...legacy, partitionId: 'part_other' } },
      { applied: { ...legacy, operation: 'other' } }]) {
      const client = createSharedCoreRpcClient({ connectNative: () => createResponderPort(() => data) });
      expect(await client.reconcileMutation(AUTH, request.mutationId)).toMatchObject(uncertain);
      client.disconnectNow();
    }
    for (const receipt of [null, legacy, { ...applied, operation: 'delete', superseded: true }]) {
      const client = createSharedCoreRpcClient({ connectNative: () => createResponderPort(() => ({ applied: receipt })) });
      expect(await client.reconcileMutation(AUTH, request.mutationId)).toMatchObject({ ok: true, applied: receipt });
      client.disconnectNow();
    }
  });
});

describe('SharedCoreRpcClient.openRefCard strict receipt verification (rejects fake/partial receipts)', () => {
  it.each([
    ['missing data field', '__OMIT_DATA__', 'INVALID_RECEIPT'],
    ['only guiReady:true ping fallback', { guiReady: true }, 'INVALID_RECEIPT'],
    ['only guiReady:false ping fallback', { guiReady: false }, 'DESKTOP_GUI_OFFLINE'],
    [
      'uiReady:false',
      { reqId: 'ref_expected_req_01', cardId: 'ref_1', uiReady: false, deduplicated: false },
      'INVALID_RECEIPT',
    ],
    [
      'mismatched business reqId',
      { reqId: 'ref_other_req_99', cardId: 'ref_1', uiReady: true, deduplicated: false },
      'INVALID_RECEIPT',
    ],
    [
      'empty cardId',
      { reqId: 'ref_expected_req_01', cardId: '   ', uiReady: true, deduplicated: false },
      'INVALID_RECEIPT',
    ],
    [
      'missing boolean deduplicated',
      { reqId: 'ref_expected_req_01', cardId: 'ref_1', uiReady: true },
      'INVALID_RECEIPT',
    ],
  ] as const)('rejects %s instead of fabricating ref_unknown', async (_label, fakeData, expectedCode) => {
    const client = createSharedCoreRpcClient({
      connectNative: () => createResponderPort(() => fakeData),
    });
    const res = await client.openRefCard(AUTH, PAYLOAD);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe(expectedCode);
    }
    client.disconnectNow();
  });

  it('accepts a complete verified receipt with matching business reqId, non-empty cardId, uiReady===true, and boolean deduplicated', async () => {
    const client = createSharedCoreRpcClient({
      connectNative: () =>
        createResponderPort(() => ({
          reqId: 'ref_expected_req_01',
          cardId: 'ref_7',
          uiReady: true,
          deduplicated: true,
        })),
    });
    const res = await client.openRefCard(AUTH, PAYLOAD);
    expect(res).toEqual({
      ok: true,
      reqId: 'ref_expected_req_01',
      cardId: 'ref_7',
      uiReady: true,
      deduplicated: true,
    });
    client.disconnectNow();
  });

  it('ref-counts partition watches, routes core.partitionInvalidated events, keeps port alive only while watched, and resumes idle disconnect on unwatch', async () => {
    const sentOps: string[] = [];
    const listeners = new Set<(msg: unknown) => void>();
    let disconnectCount = 0;

    const client = createSharedCoreRpcClient({
      idleDisconnectMs: 25,
      connectNative: () => ({
        postMessage(msg: unknown) {
          const frame = msg as { reqId: string; op: string; payload?: { partitionId?: string } };
          sentOps.push(frame.op);
          queueMicrotask(() => {
            for (const fn of listeners) {
              fn({
                reqId: frame.reqId,
                ok: true,
                data:
                  frame.op === 'store.watchPartition'
                    ? { watching: true, partitionId: frame.payload?.partitionId, revision: 3 }
                    : { watching: false },
              });
            }
          });
        },
        disconnect() {
          disconnectCount += 1;
        },
        onMessage(fn) {
          listeners.add(fn);
        },
        onDisconnect() {},
      }),
    });

    const received: { partitionId: string; revision: number }[] = [];
    const unsub = client.onPartitionInvalidated(ev => received.push(ev));

    const w1 = await client.acquirePartitionWatch(AUTH);
    const w2 = await client.acquirePartitionWatch(AUTH);
    expect(w1).toEqual({ ok: true, revision: 3 });
    expect(w2).toEqual({ ok: true, revision: 3 });

    // Port stays active past idleDisconnectMs while watchedPartitions.size > 0
    await new Promise(r => setTimeout(r, 45));
    expect(client.isPortActive()).toBe(true);
    expect(disconnectCount).toBe(0);

    for (const fn of listeners) {
      fn({ event: true, type: 'core.partitionInvalidated', partitionId: 'part_01mori', revision: 4 });
    }
    expect(received).toEqual([{ partitionId: 'part_01mori', revision: 4 }]);

    // First release decrements ref-count from 2 -> 1 without unwatching
    await client.releasePartitionWatch('part_01mori');
    expect(sentOps.filter(op => op === 'store.unwatchPartition')).toHaveLength(0);

    // Final release decrements 1 -> 0, sends store.unwatchPartition, and schedules idle disconnect
    await client.releasePartitionWatch('part_01mori');
    expect(sentOps.filter(op => op === 'store.unwatchPartition')).toHaveLength(1);
    await new Promise(r => setTimeout(r, 45));
    expect(client.isPortActive()).toBe(false);
    expect(disconnectCount).toBe(1);

    unsub();
  });

  it('blocks local delivery ops on store.recall, enforces 120s timeout on pairing.grantRecall, and parses recall reconcile & authority inspection', async () => {
    const sentOps: string[] = [];
    const client = createSharedCoreRpcClient({
      rpcTimeoutMs: 25,
      connectNative: () => {
        const listeners = new Set<(msg: unknown) => void>();
        return {
          postMessage(raw: unknown) {
            const frame = raw as { reqId: string; op: string };
            sentOps.push(frame.op);
            if (frame.op === 'pairing.grantRecall') {
              // Respond after 45ms (> default 25ms rpcTimeoutMs!) to prove 120s human-approval timeout applies
              setTimeout(() => {
                for (const fn of listeners) {
                  fn({
                    reqId: frame.reqId,
                    ok: true,
                    data: {
                      ok: true,
                      grant: {
                        pairingId: AUTH.pairingId,
                        profileLabel: 'Test Chrome',
                        partitionId: AUTH.partitionId,
                        stableAccountId: '88001',
                        displayHandle: 'mori',
                        sessionEpoch: AUTH.sessionEpoch,
                        authRev: 2,
                        capabilities: ['read_search', 'manage_settings', 'import_delete'],
                        recallManagementGranted: true,
                        createdAtMs: 100,
                        revokedAtMs: null,
                      },
                      token: { ...AUTH, authRev: 2 },
                    },
                  });
                }
              }, 45);
              return;
            }
            if (frame.op === 'store.reconcileMutation') {
              queueMicrotask(() => {
                for (const fn of listeners) {
                  fn({
                    reqId: frame.reqId,
                    ok: true,
                    data: {
                      applied: null,
                      recall: { mutationId: 'mut_r_1', recallRev: 7, superseded: true },
                    },
                  });
                }
              });
              return;
            }
            if (frame.op === 'core.getAuthorityState') {
              queueMicrotask(() => {
                for (const fn of listeners) {
                  fn({
                    reqId: frame.reqId,
                    ok: true,
                    data: {
                      ledger: null,
                      recallSupported: true,
                      hasRecallState: true,
                      grant: {
                        capabilities: ['read_search', 'manage_settings'],
                        recallManagementGranted: false,
                        authRev: 99,
                      },
                    },
                  });
                }
              });
            }
          },
          disconnect() {},
          onMessage(fn) {
            listeners.add(fn);
          },
          onDisconnect() {},
        };
      },
    });

    // Local delivery ops are rejected client-side without touching Native Host
    for (const op of ['plan', 'schedule', 'tick', 'verify', 'settle', 'click'] as const) {
      const blocked = await client.recall(AUTH, {
        partitionId: AUTH.partitionId,
        authorityEpoch: 1,
        querySeq: 1,
        op,
      });
      expect(blocked).toMatchObject({ ok: false, error: 'FORBIDDEN' });
    }
    expect(sentOps).toHaveLength(0);

    // 120s timeout allows pairing.grantRecall to succeed past the 25ms normal RPC timeout
    const granted = await client.requestRecallGrant(AUTH);
    expect(granted.ok).toBe(true);
    if (granted.ok) {
      expect(granted.token.authRev).toBe(2);
      expect(granted.grant.recallManagementGranted).toBe(true);
    }

    // Reconcile parses recall receipt
    const recon = await client.reconcileMutation(AUTH, 'mut_r_1');
    expect(recon).toEqual({
      ok: true,
      applied: null,
      recall: { mutationId: 'mut_r_1', recallRev: 7, superseded: true },
    });

    // Authority inspection never infers recallManagementGranted from high authRev
    const inspected = await client.inspectAuthorityState(AUTH.partitionId, AUTH);
    expect(inspected.ok).toBe(true);
    if (inspected.ok) {
      expect(inspected.recallSupported).toBe(true);
      expect(inspected.hasRecallState).toBe(true);
      expect(inspected.grant?.authRev).toBe(99);
      expect(inspected.grant?.recallManagementGranted).toBe(false);
    }

    client.disconnectNow();
  });
});
