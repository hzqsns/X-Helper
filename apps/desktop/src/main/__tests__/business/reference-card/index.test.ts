import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';
import { Window as HappyDomWindow } from 'happy-dom';
import { describe, expect, it } from 'vitest';
import { saveReferenceToOriginPartition } from '../../../business/bookmarks';
import {
  buildEphemeralReferenceRow,
  createReferenceCardSessionManager,
} from '../../../business/reference-card';
import {
  createWindowCoordinator,
  waitUntilReferenceWindowLoaded,
  type ReferenceRenderWindowPort,
  type WindowPort,
} from '../../../core/windows/coordinator';
import type {
  AuthorityLedgerRecord,
  BookmarkUpsertInput,
  DisplayedRefCardPost,
  PairingGrant,
} from '@xh/contracts';

function createStubWindow(): WindowPort & {
  state: { visible: boolean; focused: boolean; destroyed: boolean; showInactiveCalls: number };
} {
  const state = { visible: false, focused: false, destroyed: false, showInactiveCalls: 0 };
  return {
    state,
    isVisible: () => !state.destroyed && state.visible,
    isFocused: () => !state.destroyed && state.focused,
    isDestroyed: () => state.destroyed,
    show: () => {
      state.visible = true;
    },
    showInactive: () => {
      state.visible = true;
      state.showInactiveCalls += 1;
    },
    hide: () => {
      state.visible = false;
      state.focused = false;
    },
    focus: () => {},
    blur: () => {
      state.focused = false;
    },
    destroy: () => {
      state.visible = false;
      state.focused = false;
      state.destroyed = true;
    },
  };
}

function makeDisplayedPost(postId = '1001', text = '参考卡正文 1001'): DisplayedRefCardPost {
  return {
    postId,
    authorHandle: 'linmo_dev',
    authorName: '林默',
    publishedDate: '2026-12-28',
    text,
    isExcerpt: false,
    externalLinks: [{ url: 'https://github.com/electron/fuses', label: 'github.com/electron/fuses' }],
  };
}

describe('Desktop DT-01 reference card session manager (real render readiness, cardId replacement, source isolation, and post-await save recheck)', () => {
  function setupHarness(options?: {
    guiReady?: boolean;
    maxSources?: number;
    maxReqIdsPerSource?: number;
    waitUntilWindowReady?: (cardId: string) => Promise<void>;
  }) {
    let refWin: ReturnType<typeof createStubWindow> | null = null;
    let guiReady = options?.guiReady ?? true;
    const coordinator = createWindowCoordinator({
      nowMs: () => 100,
      isMac: true,
      ensurePaletteWindow: () => ({ win: createStubWindow(), instanceId: 1 }),
      getPaletteWindow: () => null,
      ensureReferenceWindow: () =>
        refWin && !refWin.isDestroyed() ? refWin : (refWin = createStubWindow()),
      getReferenceWindow: () => refWin,
      ensureWorkbenchWindow: () => createStubWindow(),
      getWorkbenchWindow: () => null,
      hideAppForExternalFocus: () => {},
      onBroadcastState: () => {},
    });

    const manager = createReferenceCardSessionManager({
      guiReady: () => guiReady,
      pinCard: card => coordinator.pinReferenceCard(card),
      getActiveCard: () => coordinator.getActiveReferenceCard(),
      releaseFailedCard: cardId => {
        coordinator.closeReferenceCard(cardId);
      },
      waitUntilWindowReady: options?.waitUntilWindowReady,
      maxSources: options?.maxSources,
      maxReqIdsPerSource: options?.maxReqIdsPerSource,
    });

    return {
      coordinator,
      manager,
      getRefWin: () => refWin,
      setGuiReady: (next: boolean) => {
        guiReady = next;
      },
    };
  }

  it('shares in-flight wait for concurrent duplicate reqId (never resolves before ready) and cleans up without caching when wait fails (Review A)', async () => {
    let finishRender!: () => void;
    let failRender!: (err: Error) => void;
    let shouldFailFirst = true;

    const { coordinator, manager, getRefWin } = setupHarness({
      waitUntilWindowReady: () =>
        new Promise<void>((resolve, reject) => {
          finishRender = resolve;
          failRender = reject;
          if (!shouldFailFirst) resolve();
        }),
    });

    // 1. First attempt + concurrent duplicate with same (pairingId, reqId) while render is still pending
    let firstSettled = false;
    let secondSettled = false;
    const p1 = manager
      .openFromExtension({
        pairingId: 'pair_A',
        partitionId: 'part_01mori',
        sourceDisplayHandle: 'mori',
        reqId: 'req_inflight_1',
        grantCapabilities: ['send_ref_card'],
        displayedPost: makeDisplayedPost('1001', '未完成加载内容'),
      })
      .then(res => {
        firstSettled = true;
        return res;
      });

    const p2 = manager
      .openFromExtension({
        pairingId: 'pair_A',
        partitionId: 'part_01mori',
        sourceDisplayHandle: 'mori',
        reqId: 'req_inflight_1',
        grantCapabilities: ['send_ref_card'],
        displayedPost: makeDisplayedPost('1001', '未完成加载内容'),
      })
      .then(res => {
        secondSettled = true;
        return res;
      });

    await Promise.resolve();
    // Neither call may report uiReady:true before window load/render completes!
    expect(firstSettled).toBe(false);
    expect(secondSettled).toBe(false);

    // Simulate render/load failure -> BOTH fail, undelivered card is wiped, and receipt is NOT cached!
    failRender(new Error('REFERENCE_WINDOW_LOAD_TIMEOUT'));
    const [failed1, failed2] = await Promise.all([p1, p2]);
    expect(failed1).toMatchObject({ ok: false, code: 'DESKTOP_GUI_OFFLINE' });
    expect(failed2).toMatchObject({ ok: false, code: 'DESKTOP_GUI_OFFLINE' });
    expect(coordinator.getActiveReferenceCard()).toBeNull();
    expect(getRefWin()?.isDestroyed()).toBe(true);
    expect(manager.getTrackedReqCountForSource('pair_A')).toBe(0);

    // 2. Subsequent retry with the EXACT SAME reqId genuinely retries, waits for real render, and only then caches!
    let finishSecondAttempt!: () => void;
    const { coordinator: coord2, manager: mgr2 } = setupHarness({
      waitUntilWindowReady: () =>
        new Promise<void>(resolve => {
          finishSecondAttempt = resolve;
        }),
    });
    let c1Done = false;
    let c2Done = false;
    const c1 = mgr2
      .openFromExtension({
        pairingId: 'pair_A',
        partitionId: 'part_01mori',
        sourceDisplayHandle: 'mori',
        reqId: 'req_inflight_1',
        grantCapabilities: ['send_ref_card'],
        displayedPost: makeDisplayedPost('1001', '重试成功内容'),
      })
      .then(r => {
        c1Done = true;
        return r;
      });
    const c2 = mgr2
      .openFromExtension({
        pairingId: 'pair_A',
        partitionId: 'part_01mori',
        sourceDisplayHandle: 'mori',
        reqId: 'req_inflight_1',
        grantCapabilities: ['send_ref_card'],
        displayedPost: makeDisplayedPost('1001', '重试成功内容'),
      })
      .then(r => {
        c2Done = true;
        return r;
      });
    await Promise.resolve();
    expect(c1Done).toBe(false);
    expect(c2Done).toBe(false);

    finishSecondAttempt();
    const [ok1, ok2] = await Promise.all([c1, c2]);
    expect(ok1).toEqual({
      ok: true,
      reqId: 'req_inflight_1',
      cardId: 'ref_1',
      uiReady: true,
      deduplicated: false,
    });
    expect(ok2).toEqual({
      ok: true,
      reqId: 'req_inflight_1',
      cardId: 'ref_1',
      uiReady: true,
      deduplicated: true,
    });
    expect(coord2.getActiveReferenceCard()?.row.text).toBe('重试成功内容');
    shouldFailFirst = false;
    void finishRender;
  });

  it('reuses cardId ONLY for identical origin pairingId AND identical snapshot, minting new cardId when origin or snapshot changes while reusing window (Review B)', async () => {
    const { coordinator, manager, getRefWin } = setupHarness();

    // 1. Two independent reqIds from SAME pairingId with IDENTICAL snapshot reuse ref_1
    const r1 = await manager.openFromExtension({
      pairingId: 'pair_profile_a',
      partitionId: 'part_01mori',
      sourceDisplayHandle: 'mori',
      reqId: 'req_1',
      grantCapabilities: ['send_ref_card'],
      displayedPost: makeDisplayedPost('1001', '相同快照正文'),
    });
    const firstWin = getRefWin();
    const r2 = await manager.openFromExtension({
      pairingId: 'pair_profile_a',
      partitionId: 'part_01mori',
      sourceDisplayHandle: 'mori',
      reqId: 'req_2',
      grantCapabilities: ['send_ref_card'],
      displayedPost: makeDisplayedPost('1001', '相同快照正文'),
    });
    expect(r1).toMatchObject({ ok: true, cardId: 'ref_1', deduplicated: false });
    expect(r2).toMatchObject({ ok: true, cardId: 'ref_1', deduplicated: false });
    expect(getRefWin()).toBe(firstWin);

    // 2. Same partition + same postId but UPDATED text (e.g. expanded full text) -> reuses window, NEW cardId ref_2!
    const r3UpdatedText = await manager.openFromExtension({
      pairingId: 'pair_profile_a',
      partitionId: 'part_01mori',
      sourceDisplayHandle: 'mori',
      reqId: 'req_3',
      grantCapabilities: ['send_ref_card'],
      displayedPost: makeDisplayedPost('1001', '展开后的全新完整正文'),
    });
    expect(r3UpdatedText).toMatchObject({ ok: true, cardId: 'ref_2', deduplicated: false });
    expect(getRefWin()).toBe(firstWin);

    // 3. Same partition + same postId + same text but DIFFERENT pairingId (`pair_profile_b`) -> reuses window, NEW cardId ref_3!
    const r4OtherOrigin = await manager.openFromExtension({
      pairingId: 'pair_profile_b',
      partitionId: 'part_01mori',
      sourceDisplayHandle: 'mori',
      reqId: 'req_4',
      grantCapabilities: ['send_ref_card'],
      displayedPost: makeDisplayedPost('1001', '展开后的全新完整正文'),
    });
    expect(r4OtherOrigin).toMatchObject({ ok: true, cardId: 'ref_3', deduplicated: false });
    expect(getRefWin()).toBe(firstWin);
    expect(coordinator.getActiveReferenceCard()?.originPairingId).toBe('pair_profile_b');

    // 4. Close card, then replay old req_1 -> deduplicated without reopening destroyed window
    coordinator.closeReferenceCard('ref_3');
    const replay1 = await manager.openFromExtension({
      pairingId: 'pair_profile_a',
      partitionId: 'part_01mori',
      sourceDisplayHandle: 'mori',
      reqId: 'req_1',
      grantCapabilities: ['send_ref_card'],
      displayedPost: makeDisplayedPost('1001', '相同快照正文'),
    });
    expect(replay1).toEqual({
      ok: true,
      reqId: 'req_1',
      cardId: 'ref_1',
      uiReady: true,
      deduplicated: true,
    });
    expect(coordinator.getActiveReferenceCard()).toBeNull();
  });

  it('isolates reqId idempotency per authorized pairingId, enforces bounded memory, and avoids caching when offline', async () => {
    const { manager, setGuiReady } = setupHarness({ guiReady: false, maxSources: 2, maxReqIdsPerSource: 2 });

    expect(
      await manager.openFromExtension({
        pairingId: 'pair_A',
        partitionId: 'part_01mori',
        sourceDisplayHandle: 'mori',
        reqId: 'shared_req',
        grantCapabilities: ['send_ref_card'],
        displayedPost: makeDisplayedPost('2001'),
      }),
    ).toEqual({ ok: false, code: 'DESKTOP_GUI_OFFLINE', error: '桌面参考窗未运行，未发送' });

    setGuiReady(true);
    const fromA = await manager.openFromExtension({
      pairingId: 'pair_A',
      partitionId: 'part_01mori',
      sourceDisplayHandle: 'mori',
      reqId: 'shared_req',
      grantCapabilities: ['send_ref_card'],
      displayedPost: makeDisplayedPost('2001'),
    });
    const fromB = await manager.openFromExtension({
      pairingId: 'pair_B',
      partitionId: 'part_01mori',
      sourceDisplayHandle: 'mori',
      reqId: 'shared_req',
      grantCapabilities: ['send_ref_card'],
      displayedPost: makeDisplayedPost('2002'),
    });
    expect(fromA.ok && !fromA.deduplicated).toBe(true);
    expect(fromB.ok && !fromB.deduplicated).toBe(true);

    await manager.openFromExtension({
      pairingId: 'pair_B',
      partitionId: 'part_01mori',
      sourceDisplayHandle: 'mori',
      reqId: 'b_2',
      grantCapabilities: ['send_ref_card'],
      displayedPost: makeDisplayedPost('2003'),
    });
    await manager.openFromExtension({
      pairingId: 'pair_B',
      partitionId: 'part_01mori',
      sourceDisplayHandle: 'mori',
      reqId: 'b_3',
      grantCapabilities: ['send_ref_card'],
      displayedPost: makeDisplayedPost('2004'),
    });
    expect(manager.getTrackedReqCountForSource('pair_B')).toBe(2);

    await manager.openFromExtension({
      pairingId: 'pair_C',
      partitionId: 'part_01mori',
      sourceDisplayHandle: 'mori',
      reqId: 'c_1',
      grantCapabilities: ['send_ref_card'],
      displayedPost: makeDisplayedPost('2005'),
    });
    expect(manager.getTrackedSourceCount()).toBe(2);
    expect(manager.getTrackedReqCountForSource('pair_A')).toBe(0);
  });

  it('re-verifies origin write_bookmarks permission AND re-checks active card & selected partition AFTER async awaits on save (Review B & C)', async () => {
    const { manager } = setupHarness();
    const upserts: BookmarkUpsertInput[] = [];
    let selectedPartition: string | null = 'part_01mori';
    let onDuringLedgerLookup: (() => Promise<void> | void) | null = null;

    let grants: PairingGrant[] = [
      {
        pairingId: 'pair_ref_only',
        profileLabel: 'Ref Only',
        partitionId: 'part_01mori',
        stableAccountId: null,
        displayHandle: 'mori',
        sessionEpoch: 1,
        authRev: 1,
        capabilities: ['send_ref_card'],
        createdAtMs: 100,
        revokedAtMs: null,
      },
      {
        pairingId: 'pair_full',
        profileLabel: 'Full',
        partitionId: 'part_01mori',
        stableAccountId: null,
        displayHandle: 'mori',
        sessionEpoch: 1,
        authRev: 1,
        capabilities: ['send_ref_card', 'write_bookmarks'],
        createdAtMs: 110,
        revokedAtMs: null,
      },
    ];
    let ledgerMode: AuthorityLedgerRecord['mode'] = 'SHARED_SQLITE';
    let migrationPhase: AuthorityLedgerRecord['migrationPhase'] = 'IDLE';

    const fakeCore = {
      getAuthorityState: async (partitionId: string): Promise<AuthorityLedgerRecord | null> => {
        await onDuringLedgerLookup?.();
        return partitionId === 'part_01mori'
          ? {
              partitionId: 'part_01mori',
              displayHandle: 'mori',
              displayName: '@mori',
              stableAccountId: null,
              mode: ledgerMode,
              authorityEpoch: 2,
              activeMigrationId: null,
              migrationPhase,
              footprintState: 'off',
              dailyDigestEnabled: true,
              clearEpoch: 1,
              footprintMutationRev: 0,
              updatedAtMs: 200,
            }
          : null;
      },
      bookmarkUpsert: async (input: BookmarkUpsertInput) => {
        upserts.push(input);
        return { ok: true as const, saveId: 'save_1', postId: input.post.postId, status: 'unread' as const, updatedRev: 1 };
      },
    };

    const runSave = (cardId: string, confirmCrossPartition = false) =>
      manager.saveActiveCard({
        cardId,
        confirmCrossPartition,
        getCurrentSelectedPartitionId: () => selectedPartition,
        createMutationId: () => `mut_${upserts.length + 1}`,
        nowMs: 500,
        isCoreReady: () => true,
        listPairings: async () => grants,
        persistToOriginPartition: req => saveReferenceToOriginPartition(req, fakeCore),
      });

    // 1. `send_ref_card`-only grant cannot write bookmarks
    const refOnly = await manager.openFromExtension({
      pairingId: 'pair_ref_only',
      partitionId: 'part_01mori',
      sourceDisplayHandle: 'mori',
      reqId: 'r_ro',
      grantCapabilities: ['send_ref_card'],
      displayedPost: makeDisplayedPost('4001'),
    });
    expect(refOnly.ok).toBe(true);
    if (!refOnly.ok) return;
    expect(await runSave(refOnly.cardId)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(upserts).toHaveLength(0);

    // 2. Full grant: if Desktop switches selectedPartition to `part_02work` DURING async ledger lookup -> blocks unconfirmed write!
    const full1 = await manager.openFromExtension({
      pairingId: 'pair_full',
      partitionId: 'part_01mori',
      sourceDisplayHandle: 'mori',
      reqId: 'r_f1',
      grantCapabilities: ['send_ref_card', 'write_bookmarks'],
      displayedPost: makeDisplayedPost('4002', '原始可写卡'),
    });
    expect(full1.ok).toBe(true);
    if (!full1.ok) return;

    onDuringLedgerLookup = () => {
      selectedPartition = 'part_02work';
    };
    expect(await runSave(full1.cardId, false)).toMatchObject({
      ok: false,
      requiresConfirm: true,
      savedHandle: 'mori',
    });
    expect(upserts).toHaveLength(0);

    // 3. If active card is replaced by a ref-only origin card for the SAME postId DURING async ledger lookup -> aborts write!
    selectedPartition = 'part_01mori';
    onDuringLedgerLookup = async () => {
      await manager.openFromExtension({
        pairingId: 'pair_ref_only',
        partitionId: 'part_01mori',
        sourceDisplayHandle: 'mori',
        reqId: 'r_sneak_replace',
        grantCapabilities: ['send_ref_card'],
        displayedPost: makeDisplayedPost('4002', '被无写权连接替换的新卡'),
      });
    };
    expect(await runSave(full1.cardId, true)).toMatchObject({
      ok: false,
      error: '参考卡已关闭或已更新',
    });
    expect(upserts).toHaveLength(0);

    // 4. Clean confirmed cross-partition save on full grant writes strictly to `part_01mori` (0 writes to `part_02work`)
    onDuringLedgerLookup = null;
    selectedPartition = 'part_02work';
    const full2 = await manager.openFromExtension({
      pairingId: 'pair_full',
      partitionId: 'part_01mori',
      sourceDisplayHandle: 'mori',
      reqId: 'r_f2',
      grantCapabilities: ['send_ref_card', 'write_bookmarks'],
      displayedPost: makeDisplayedPost('4003', '确认归回原分区保存'),
    });
    expect(full2.ok).toBe(true);
    if (!full2.ok) return;
    expect(await runSave(full2.cardId, true)).toEqual({ ok: true, savedHandle: 'mori' });
    expect(upserts).toHaveLength(1);
    expect(upserts[0]?.partitionId).toBe('part_01mori');

    // 5. Unmigrated EXT_IDB & MIGRATION_FROZEN & revoked pairing are all blocked
    ledgerMode = 'EXT_IDB';
    expect(await runSave(full2.cardId, true)).toMatchObject({ ok: false, code: 'EPOCH_MISMATCH' });
    ledgerMode = 'SHARED_SQLITE';
    migrationPhase = 'FWD_COPY_VERIFY';
    expect(await runSave(full2.cardId, true)).toMatchObject({ ok: false, code: 'MIGRATION_FROZEN' });
    migrationPhase = 'IDLE';
    grants = grants.map(g => (g.pairingId === 'pair_full' ? { ...g, revokedAtMs: 900 } : g));
    expect(await runSave(full2.cardId, true)).toMatchObject({ ok: false, code: 'UNPAIRED' });
    expect(upserts).toHaveLength(1);
  });

  it('requires a one-shot rejected save from the same card, account, epoch and deletion generation to restore', async () => {
    const { manager, coordinator } = setupHarness();
    const partitionId = 'part_01mori';
    const grant: PairingGrant = {
      pairingId: 'pair_full', profileLabel: 'Full', partitionId, stableAccountId: null,
      displayHandle: 'mori', sessionEpoch: 1, authRev: 1, capabilities: ['send_ref_card', 'write_bookmarks'],
      createdAtMs: 1, revokedAtMs: null,
    };
    const opened = await manager.openFromExtension({
      pairingId: grant.pairingId, partitionId, sourceDisplayHandle: 'mori', reqId: 'open_1',
      grantCapabilities: grant.capabilities, displayedPost: makeDisplayedPost('4004'),
    });
    if (!opened.ok) throw Error(opened.code);
    const writes: BookmarkUpsertInput[] = [];
    let deletedSaveId: string | undefined;
    let authorityEpoch = 2;
    let selected = partitionId;
    let nowMs = 500;
    const save = (restoreToken?: string, confirmCrossPartition = false, cardId = opened.cardId) => manager.saveActiveCard({
      cardId, restoreToken, confirmCrossPartition, nowMs: ++nowMs, getCurrentSelectedPartitionId: () => selected,
      createMutationId: () => 'mut_' + nowMs, isCoreReady: () => true, listPairings: async () => [grant],
      persistToOriginPartition: req => saveReferenceToOriginPartition(req, {
        getAuthorityState: async () => ({
          partitionId, displayHandle: 'mori', displayName: 'Mori', stableAccountId: null,
          mode: 'SHARED_SQLITE', authorityEpoch, activeMigrationId: null, migrationPhase: 'IDLE',
          footprintState: 'off', dailyDigestEnabled: true, clearEpoch: 1, footprintMutationRev: 0, updatedAtMs: 200,
        }),
        bookmarkUpsert: async input => {
          writes.push(input);
          if (!input.clearTombstone || input.deletedSaveId !== deletedSaveId) {
            return { ok: false, code: 'TOMBSTONE_SUPPRESSED', deletedSaveId, error: '已删除' };
          }
          return { ok: true, saveId: 'new_save', postId: input.post.postId, status: 'unread', updatedRev: 1 };
        },
      }),
    });
    const getOffer = async (cross = false) => {
      const out = await save(undefined, cross);
      if (out.ok || !out.restoreToken) throw Error('no offer');
      return out.restoreToken;
    };
    expect(await save('forged')).toMatchObject({ ok: false, code: 'STALE_CONTEXT' });
    expect(writes).toHaveLength(0);
    expect(await save()).not.toHaveProperty('restoreToken');
    deletedSaveId = 'old_1';
    const previous = await getOffer();
    deletedSaveId = 'old_2';
    expect(await save(previous)).toMatchObject({ ok: false, code: 'TOMBSTONE_SUPPRESSED' });
    expect(writes.at(-1)?.deletedSaveId).toBe('old_1');
    expect(await save(previous)).toMatchObject({ ok: false, code: 'STALE_CONTEXT' });
    const beforeMigration = await getOffer();
    authorityEpoch++;
    expect(await save(beforeMigration)).toMatchObject({ ok: false, code: 'EPOCH_MISMATCH' });
    const beforeRevoke = await getOffer();
    grant.revokedAtMs = 400;
    expect(await save(beforeRevoke)).toMatchObject({ ok: false, code: 'UNPAIRED' });
    grant.revokedAtMs = null;
    const beforeSwitch = await getOffer();
    selected = 'part_02work';
    expect(await save(beforeSwitch, true)).toMatchObject({ ok: false, code: 'STALE_CONTEXT' });
    expect(await save()).toMatchObject({ ok: false, requiresConfirm: true });
    const cross = await getOffer(true);
    expect(await save(cross, false)).toMatchObject({ ok: false, requiresConfirm: true });
    const token = await getOffer(true);
    const original = writes.at(-1)!;
    expect(original.clearTombstone).toBeUndefined();
    expect(await save(token, true)).toMatchObject({ ok: true, savedHandle: 'mori' });
    expect(writes.at(-1)).toMatchObject({ partitionId, authorityEpoch, trigger: 'manual', deletedSaveId, clearTombstone: true });
    expect(writes.at(-1)!.mutationId).not.toBe(original.mutationId);
    expect(writes.at(-1)!.requestCreatedAtMs).toBeGreaterThan(original.requestCreatedAtMs);
    const lastToken = await getOffer(true);
    const count = writes.length;
    const next = coordinator.pinReferenceCard({ sourcePartitionId: partitionId, sourceDisplayHandle: 'mori',
      row: buildEphemeralReferenceRow(partitionId, makeDisplayedPost('4321')) });
    expect(await save(lastToken, true, next.cardId)).toMatchObject({ ok: false, code: 'STALE_CONTEXT' });
    expect(writes).toHaveLength(count);
  });

  it('extracts normalized GitHub repo keys without resolving short links in buildEphemeralReferenceRow', () => {
    const row = buildEphemeralReferenceRow('part_01mori', {
      postId: '5001',
      authorHandle: 'mori',
      authorName: 'Mori',
      publishedDate: '2026-12-28',
      text: '对照仓库',
      isExcerpt: true,
      externalLinks: [
        { url: 'https://github.com/Oven-Sh/Bun/issues/9', label: 'oven-sh/bun#9' },
        { url: 'https://t.co/short99', label: 't.co/short99', isShortLink: true },
      ],
    });
    expect(row.isSyntheticSample).toBe(false);
    expect(row.isExcerpt).toBe(true);
    expect(row.matchedRepoKeys).toEqual(['oven-sh/bun']);
  });

  it('rejects superseded card without clearing newer card in async DOM race, succeeds for independent reqIds reusing same cardId, and disconnects renderer MutationObserver on timeout', async () => {
    const domWin = new HappyDomWindow();
    domWin.document.body.innerHTML = '<div id="root"></div>';

    let activeObservers = 0;
    let totalObserved = 0;
    const NativeObserver = domWin.MutationObserver;
    class TrackedMutationObserver {
      private readonly inner: InstanceType<typeof NativeObserver>;
      private observing = false;

      constructor(cb: ConstructorParameters<typeof NativeObserver>[0]) {
        this.inner = new NativeObserver(cb);
      }

      observe(...args: Parameters<InstanceType<typeof NativeObserver>['observe']>) {
        if (!this.observing) {
          this.observing = true;
          activeObservers += 1;
          totalObserved += 1;
        }
        this.inner.observe(...args);
      }

      disconnect() {
        if (this.observing) {
          this.observing = false;
          activeObservers -= 1;
        }
        this.inner.disconnect();
      }

      takeRecords() {
        return this.inner.takeRecords();
      }
    }

    let refWindow: (WindowPort & ReferenceRenderWindowPort) | null = null;
    let suppressDomCommit = false;
    let pendingDomTimer: ReturnType<typeof setTimeout> | null = null;
    let renderTimeoutMs = 120;

    function createSimulatedRefWindow(): WindowPort & ReferenceRenderWindowPort {
      let visible = false;
      let destroyed = false;
      const winEvents = new EventEmitter();
      const wcEvents = new EventEmitter();

      return {
        isVisible: () => visible && !destroyed,
        isFocused: () => false,
        isDestroyed: () => destroyed,
        show: () => {
          visible = true;
        },
        showInactive: () => {
          visible = true;
        },
        hide: () => {
          visible = false;
        },
        focus: () => {},
        blur: () => {},
        destroy: () => {
          destroyed = true;
          visible = false;
          if (pendingDomTimer !== null) {
            clearTimeout(pendingDomTimer);
            pendingDomTimer = null;
          }
          domWin.document.body.innerHTML = '<div id="root"></div>';
          winEvents.emit('closed');
        },
        once: (ev, fn) => winEvents.once(ev, fn),
        removeListener: (ev, fn) => winEvents.removeListener(ev, fn),
        webContents: {
          isLoadingMainFrame: () => false,
          getURL: () => 'file:///app/index.html?window=reference',
          once: (ev, fn) => wcEvents.once(ev, fn),
          removeListener: (ev, fn) => wcEvents.removeListener(ev, fn),
          executeJavaScript: async (code: string) => {
            return await (runInNewContext(code, {
              document: domWin.document,
              MutationObserver: TrackedMutationObserver,
              setTimeout,
              clearTimeout,
            }) as Promise<unknown>);
          },
        },
      };
    }

    const coordinator = createWindowCoordinator({
      nowMs: () => 100,
      isMac: true,
      ensurePaletteWindow: () => ({ win: createStubWindow(), instanceId: 1 }),
      getPaletteWindow: () => null,
      ensureReferenceWindow: () => {
        if (!refWindow || refWindow.isDestroyed()) {
          refWindow = createSimulatedRefWindow();
        }
        return refWindow;
      },
      getReferenceWindow: () => (refWindow && !refWindow.isDestroyed() ? refWindow : null),
      ensureWorkbenchWindow: () => createStubWindow(),
      getWorkbenchWindow: () => null,
      hideAppForExternalFocus: () => {},
      onBroadcastState: () => {},
    });

    const scheduleAsyncReactCommit = () => {
      if (suppressDomCommit) return;
      if (pendingDomTimer !== null) {
        clearTimeout(pendingDomTimer);
      }
      // Coalesces rapid back-to-back state updates into a single async DOM commit of the latest active card,
      // reproducing the exact case where DOM only ever renders `ref_2` and skips `ref_1`.
      pendingDomTimer = setTimeout(() => {
        pendingDomTimer = null;
        if (suppressDomCommit) return;
        const latest = coordinator.getActiveReferenceCard();
        const root = domWin.document.getElementById('root');
        if (!root) return;
        if (!latest) {
          root.innerHTML = '';
          return;
        }
        let cardEl = root.querySelector('.xh-refcard');
        if (!cardEl) {
          cardEl = domWin.document.createElement('main');
          cardEl.setAttribute('class', 'xh-refcard');
          root.appendChild(cardEl);
        }
        cardEl.setAttribute('data-xh-card-id', latest.cardId);
      }, 15);
    };

    const session = createReferenceCardSessionManager({
      guiReady: () => true,
      pinCard: card => coordinator.pinReferenceCard(card),
      getActiveCard: () => coordinator.getActiveReferenceCard(),
      releaseFailedCard: cardId => {
        coordinator.closeReferenceCard(cardId);
      },
      waitUntilWindowReady: expectedCardId =>
        waitUntilReferenceWindowLoaded({
          expectedCardId,
          getReferenceWindow: () => (refWindow && !refWindow.isDestroyed() ? refWindow : null),
          getActiveCard: () => coordinator.getActiveReferenceCard(),
          isQuitting: () => false,
          pushBootstrapState: () => {
            scheduleAsyncReactCommit();
          },
          timeoutMs: renderTimeoutMs,
        }),
    });

    try {
      // 1. Concurrent distinct pairings, partitions, and posts: async DOM coalesces and only renders `ref_2`
      const [firstRes, secondRes] = await Promise.all([
        session.openFromExtension({
          pairingId: 'pair_alpha',
          partitionId: 'part_01mori',
          sourceDisplayHandle: 'mori',
          reqId: 'req_alpha_1',
          grantCapabilities: ['send_ref_card'],
          displayedPost: makeDisplayedPost('901', '第一张未渲染即被取代的卡'),
        }),
        session.openFromExtension({
          pairingId: 'pair_beta',
          partitionId: 'part_02alice',
          sourceDisplayHandle: 'alice',
          reqId: 'req_beta_1',
          grantCapabilities: ['send_ref_card'],
          displayedPost: makeDisplayedPost('902', '第二张实际渲染到 DOM 的卡'),
        }),
      ]);

      expect(firstRes).toEqual({
        ok: false,
        code: 'SUPERSEDED',
        error: '参考卡在就绪前已被新请求取代，未确认展示',
      });
      expect(secondRes).toEqual({
        ok: true,
        reqId: 'req_beta_1',
        cardId: 'ref_2',
        uiReady: true,
        deduplicated: false,
      });
      // Superseded first request MUST NOT clear the newer active card (`ref_2`) or cache a false receipt!
      expect(coordinator.getActiveReferenceCard()?.cardId).toBe('ref_2');
      expect(session.getTrackedReqCountForSource('pair_alpha')).toBe(0);
      expect(session.getTrackedReqCountForSource('pair_beta')).toBe(1);
      expect(activeObservers).toBe(0);

      // 2. Independent reqIds with identical pairing, partition, and snapshot reuse the same `cardId` (`ref_3`) and ALL succeed
      const samePost = makeDisplayedPost('903', '相同快照复用同一 cardId');
      const [sameConcA, sameConcB] = await Promise.all([
        session.openFromExtension({
          pairingId: 'pair_gamma',
          partitionId: 'part_03linmo',
          sourceDisplayHandle: 'linmo_dev',
          reqId: 'req_same_conc_a',
          grantCapabilities: ['send_ref_card'],
          displayedPost: samePost,
        }),
        session.openFromExtension({
          pairingId: 'pair_gamma',
          partitionId: 'part_03linmo',
          sourceDisplayHandle: 'linmo_dev',
          reqId: 'req_same_conc_b',
          grantCapabilities: ['send_ref_card'],
          displayedPost: samePost,
        }),
      ]);
      expect(sameConcA).toEqual({
        ok: true,
        reqId: 'req_same_conc_a',
        cardId: 'ref_3',
        uiReady: true,
        deduplicated: false,
      });
      expect(sameConcB).toEqual({
        ok: true,
        reqId: 'req_same_conc_b',
        cardId: 'ref_3',
        uiReady: true,
        deduplicated: false,
      });

      const sameSeqC = await session.openFromExtension({
        pairingId: 'pair_gamma',
        partitionId: 'part_03linmo',
        sourceDisplayHandle: 'linmo_dev',
        reqId: 'req_same_seq_c',
        grantCapabilities: ['send_ref_card'],
        displayedPost: samePost,
      });
      expect(sameSeqC).toEqual({
        ok: true,
        reqId: 'req_same_seq_c',
        cardId: 'ref_3',
        uiReady: true,
        deduplicated: false,
      });
      expect(activeObservers).toBe(0);

      // 3. Render wait timeout disconnects renderer MutationObserver and releases undelivered card
      suppressDomCommit = true;
      renderTimeoutMs = 35;
      const observedBeforeTimeout = totalObserved;
      const timedOutRes = await session.openFromExtension({
        pairingId: 'pair_timeout',
        partitionId: 'part_04timeout',
        sourceDisplayHandle: 'mori',
        reqId: 'req_timeout_1',
        grantCapabilities: ['send_ref_card'],
        displayedPost: makeDisplayedPost('904', '超时未渲染的卡片'),
      });
      expect(timedOutRes).toEqual({
        ok: false,
        code: 'DESKTOP_GUI_OFFLINE',
        error: '桌面参考窗未运行，未发送',
      });
      expect(totalObserved).toBeGreaterThan(observedBeforeTimeout);
      expect(activeObservers).toBe(0);
      expect(coordinator.getActiveReferenceCard()).toBeNull();
      expect(session.getTrackedReqCountForSource('pair_timeout')).toBe(0);
    } finally {
      if (pendingDomTimer !== null) clearTimeout(pendingDomTimer);
      await domWin.happyDOM.close();
    }
  });
});
