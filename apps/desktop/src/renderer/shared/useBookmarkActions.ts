import { useEffect, useRef, useState } from 'react';
import type { SearchResultRow } from '@xh/contracts';
import type { DesktopBookmarkChange, DesktopBookmarkTarget, DesktopSearchOutput } from '../../ipc/registry';

type Status = DesktopBookmarkChange['status'];
export type ChangeBookmark = (params: DesktopBookmarkChange) => Promise<{ ok: boolean; error?: string }>;

export type DeleteBookmark = (params: DesktopBookmarkTarget) => Promise<{ ok: boolean; error?: string }>;

export const bookmarkLabels = { unread: '未读', read: '已读', archived: '已归档' };
const actionLabels = { unread: '恢复未读', read: '标为已读', archived: '归档' };
const transitions: Record<Status, readonly Status[]> = {
  unread: ['read', 'archived'],
  read: ['unread', 'archived'],
  archived: ['read', 'unread'],
};

export function useBookmarkActions(
  row: SearchResultRow | null,
  output: DesktopSearchOutput & { loading: boolean },
  selected: string | null,
  change: ChangeBookmark | undefined,
  onSuccess: (status: Status) => void,
  remove?: DeleteBookmark,
) {
  const authorityEpoch = output.sourceEpochSnapshot?.authorityEpoch;
  const saveId = row?.saveId;
  const postId = row?.postId;
  const current = row?.memoryBadges.bookmarkStatus;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmation, setConfirmation] = useState<string | null>(null);
  const pending = useRef<symbol | null>(null);
  const key = JSON.stringify([selected, authorityEpoch, postId, saveId, current]);
  const eligible = Boolean(change && selected && row?.partitionId === selected && !row.isSyntheticSample &&
    current && postId && saveId && authorityEpoch && output.status === 'ok');
  const canRemove = eligible && !!remove;

  useEffect(() => {
    setConfirmation(null);
    setError('');
    setBusy(false);
    return () => { pending.current = null; };
  }, [key, eligible, canRemove]);

  if (!eligible || !change || !selected || !current || !postId || !saveId || !authorityEpoch) {
    return { actions: [], error: '', deletion: null };
  }

  const target = { partitionId: selected, authorityEpoch, saveId, postId, expectedStatus: current };
  const disabled = busy || output.loading;
  async function submit(write: () => Promise<{ ok: boolean; error?: string }>, status?: Status) {
    if (pending.current || disabled) return;
    const ticket = Symbol();
    pending.current = ticket;
    setConfirmation(null);
    setBusy(true);
    setError('');
    try {
      const response = await write();
      if (ticket !== pending.current) return;
      if (!response.ok) {
        setError(response.error || '收藏未更新，请重新查看');
        return;
      }
      // The authoritative search refresh supplies both the badge and row membership.
      if (status) onSuccess(status);
    } catch {
      if (ticket === pending.current) setError('收藏状态待核对，请重新查看');
    } finally {
      if (ticket === pending.current) {
        pending.current = null;
        setBusy(false);
      }
    }
  }

  const actions = transitions[current].map(status => ({
    id: status,
    label: actionLabels[status],
    disabled,
    run: () => submit(() => change({ ...target, status }), status),
  }));
  const deletion = remove ? {
    disabled,
    confirming: confirmation === key,
    begin() {
      if (disabled || pending.current) return;
      setError('');
      setConfirmation(key);
    },
    cancel: () => setConfirmation(null),
    confirm: () => confirmation === key && submit(() => remove(target)),
  } : null;
  return { actions, error, deletion };
}
