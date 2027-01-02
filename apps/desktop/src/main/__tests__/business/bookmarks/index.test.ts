import { expect, it, vi } from 'vitest';
import type { AuthorityLedgerRecord, BookmarkUpdateStateInput, StorageProvider } from '@xh/contracts';
import { deleteBookmark, updateStatus } from '../../../business/bookmarks';

const request: BookmarkUpdateStateInput = {
  partitionId: 'part_01mori', postId: '1234', saveId: 'save_1234', authorityEpoch: 2,
  mutationId: 'desk_change', requestCreatedAtMs: 1700000000000, status: 'archived', expectedStatus: 'unread',
};
const ledger: AuthorityLedgerRecord = {
  partitionId: request.partitionId, displayHandle: 'mori', displayName: 'Mori', stableAccountId: null,
  mode: 'SHARED_SQLITE', authorityEpoch: 2, migrationPhase: 'IDLE', activeMigrationId: null,
  footprintState: 'off', clearEpoch: 1, footprintMutationRev: 0, dailyDigestEnabled: true, updatedAtMs: 1,
};
const confirmed = {
  ok: true, postId: request.postId, saveId: request.saveId,
  status: request.status, updatedRev: 3, cancelledReminders: 1,
} as const;
function service() {
  return {
    getAuthorityState: vi.fn<StorageProvider['getAuthorityState']>().mockResolvedValue(ledger),
    bookmarkUpdateState: vi.fn<StorageProvider['bookmarkUpdateState']>().mockResolvedValue(confirmed),
  };
}

it('sends the displayed save generation and authority epoch unchanged to the authoritative worker', async () => {
  const core = service();
  expect(await updateStatus(request, () => ledger.partitionId, core)).toEqual(confirmed);
  expect(core.bookmarkUpdateState).toHaveBeenCalledExactlyOnceWith(request);
});

it('refuses stale selections, migrations and epochs before writing', async () => {
  const core = service();
  const invalid: (AuthorityLedgerRecord | null)[] = [
    null, { ...ledger, partitionId: 'part_02alice' }, { ...ledger, mode: 'EXT_IDB' },
    { ...ledger, authorityEpoch: 4 }, { ...ledger, migrationPhase: 'REV_FREEZING' },
  ];
  for (const value of invalid) {
    core.getAuthorityState.mockResolvedValueOnce(value);
    expect((await updateStatus(request, () => ledger.partitionId, core)).ok).toBe(false);
  }
  expect((await updateStatus(request, () => 'part_02alice', core)).ok).toBe(false);
  expect(core.bookmarkUpdateState).not.toHaveBeenCalled();
});

it('never confirms a superseded or unrelated result, timeout, or late receipt after switching', async () => {
  const core = service();
  for (const mismatch of [{ superseded: true }, { saveId: 'new_save' }, { postId: '4321' }, { status: 'read' as const }]) {
    core.bookmarkUpdateState.mockResolvedValueOnce({ ...confirmed, ...mismatch });
    expect((await updateStatus(request, () => ledger.partitionId, core)).ok).toBe(false);
  }
  const uncertain = { ok: false, code: 'TIMEOUT_UNCONFIRMED', error: '状态待核对' } as const;
  core.bookmarkUpdateState.mockResolvedValueOnce(uncertain);
  expect(await updateStatus(request, () => ledger.partitionId, core)).toEqual(uncertain);
  const selected = vi.fn(() => 'part_02alice').mockReturnValueOnce(ledger.partitionId);
  expect((await updateStatus(request, selected, core)).ok).toBe(false);
  expect(core.bookmarkUpdateState).toHaveBeenCalledTimes(6);
});

const deletion = { partitionId: request.partitionId, postId: request.postId, saveId: request.saveId,
  authorityEpoch: request.authorityEpoch, expectedStatus: 'unread', mutationId: 'desk_delete_test' } as const;
const receipt = { ok: true, postId: deletion.postId, deletedSaveId: deletion.saveId, deletedAtMs: 12 } as const;
function deleteService() {
  return {
    getAuthorityState: vi.fn<StorageProvider['getAuthorityState']>().mockResolvedValue(ledger),
    bookmarkDelete: vi.fn<StorageProvider['bookmarkDelete']>().mockResolvedValue(receipt),
  };
}

it('deletes only the displayed shared bookmark and forwards the exact observed status', async () => {
  const core = deleteService();
  for (const stale of [null, { ...ledger, mode: 'EXT_IDB' as const }, { ...ledger, authorityEpoch: 7 },
    { ...ledger, migrationPhase: 'REV_FREEZING' as const }, { ...ledger, partitionId: 'part_02alice' }]) {
    core.getAuthorityState.mockResolvedValueOnce(stale);
    expect((await deleteBookmark(deletion, () => ledger.partitionId, core)).ok).toBe(false);
  }
  expect((await deleteBookmark(deletion, () => null, core)).ok).toBe(false);
  expect(core.bookmarkDelete).not.toHaveBeenCalled();
  expect(await deleteBookmark(deletion, () => ledger.partitionId, core)).toEqual({ ok: true });
  expect(core.bookmarkDelete).toHaveBeenCalledExactlyOnceWith(deletion);
});

it('rejects stale, superseded, failed or cross-epoch deletion receipts', async () => {
  const core = deleteService();
  for (const mismatch of [{ superseded: true }, { deletedSaveId: 'wrong_save' }, { postId: '9898' }]) {
    core.bookmarkDelete.mockResolvedValueOnce({ ...receipt, ...mismatch });
    expect((await deleteBookmark(deletion, () => ledger.partitionId, core)).ok).toBe(false);
  }
  core.bookmarkDelete.mockResolvedValueOnce({ ok: false, code: 'STALE_CONTEXT', error: '状态已改变' });
  expect((await deleteBookmark(deletion, () => ledger.partitionId, core)).ok).toBe(false);
  core.getAuthorityState.mockResolvedValueOnce(ledger).mockResolvedValueOnce({ ...ledger, authorityEpoch: 4 });
  expect((await deleteBookmark(deletion, () => ledger.partitionId, core)).ok).toBe(false);
  const selected = vi.fn(() => 'part_02alice').mockReturnValueOnce(ledger.partitionId);
  expect((await deleteBookmark(deletion, selected, core)).ok).toBe(false);
});
