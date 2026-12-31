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
});
