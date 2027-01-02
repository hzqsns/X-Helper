import { CHUNK_BYTES } from '@xh/contracts';
import type { LibraryReply } from '../../../messaging/registry';
import type { SharedCoreRpcClient } from '../../core/ports';
import type { ExtensionDbBackend } from '../../core/storage/repositories';
import { binding, type Binding } from '../../core/storage/bindings';
import { sourcePart, persistPart } from '../../core/storage/archive';
import { sha256 } from '../../core/storage/digest';
import { encode } from './transfer';

export async function prepareMedia(backend: ExtensionDbBackend, link: Binding) {
  if (!link.migration) return;
  const queue = await backend.read(state => [...state.bookmarks.values()].flatMap(bm =>
    bm.partitionId !== link.token.partitionId ? [] : bm.mediaSha256s.map(sha256 => ({ postId: bm.postId, saveId: bm.saveId, sha256 }))),
  { partitionId: link.token.partitionId, tables: ['bookmarks'] });
  delete link.media;
  if (queue.length) link.media = { ...link.migration, queue, total: queue.length, index: 0 };
}

export async function finishSwitched(backend: ExtensionDbBackend, link: Binding,
  ledger: import('@xh/contracts').AuthorityLedgerRecord, store: typeof binding = binding) {
  if (!link.migration || ledger.migrationPhase !== 'IDLE' ||
      link.migration.reverse !== (ledger.mode === 'EXT_IDB')) return;
  await prepareMedia(backend, link);
  delete link.migration;
  await store(ledger.partitionId, link);
}

export async function nextMedia(backend: ExtensionDbBackend, rpc: SharedCoreRpcClient, link: Binding,
  store: typeof binding = binding): Promise<LibraryReply> {
  const current = link.media;
  // Only an explicit new run retries the deferred jobs.
  if (current && !current.queue.length && current.failed?.length) {
    current.queue = current.failed;
    current.total = current.queue.length;
    current.failed = [];
  }
  const job = current?.queue[0];
  if (!current || !job) return { ok: true, message: '没有待迁移的媒体' };
  const { partitionId } = link.token;
  const { index } = current;
  const { postId, saveId, sha256: hash } = job;
  const scope: import('../../core/storage/repositories').Scope = { partitionId, postId, tables: ['bookmarks', 'ledgers'] };
  const args = { ...job, partitionId, migrationId: current.id, index };
  const failed = () => ({ ok: false, pendingMedia: current.queue.length,
    message: '媒体尚未完成，剩余 ' + current.queue.length + ' 项。请保留原始副本，连接桌面后继续' });
  async function defer() {
    if (!current || !job) return failed();
    // Source loss can precede the media RPC that would normally report STALE_CONTEXT.
    // An unavailable Core (or a revoked grant) is not evidence of deletion.
    let obsolete = false;
    if (!current.reverse) {
      const reply = await rpc.getBookmark(link.token, postId).catch(() => null);
      if (reply?.ok) {
        const bm = reply.bookmark;
        obsolete = bm === null || (bm?.partitionId === partitionId && bm.postId === postId &&
          typeof bm.saveId === 'string' && bm.saveId.length > 0 && Array.isArray(bm.mediaSha256s) &&
          bm.mediaSha256s.every(value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)) &&
          (bm.saveId !== saveId || !bm.mediaSha256s.includes(hash)));
      }
    }
    if (!obsolete) (current.failed ??= []).push(job);
    current.queue.shift();
    current.index = 0;
    delete current.parts;
    if (!current.queue.length && !current.failed?.length) delete link.media;
    await store(partitionId, link);
    if (obsolete) {
      return { ok: true, pendingMedia: current.queue.length, failedMedia: current.failed?.map(item => item.postId) ?? [],
        message: '已核实原收藏不再引用该媒体，已跳过旧任务' };
    }
    const deferred = current.failed ?? [];
    return { ok: true, pendingMedia: current.queue.length, failedMedia: deferred.map(item => item.postId),
      message: '媒体缺失或校验失败，请保留原始副本，恢复文件并连接原配对后重试。未完成 ' + deferred.length + ' 项' };
  }
  let skip = false;
  try {
    if (!/^[0-9a-f]{64}$/.test(hash)) return defer();
    if (current.reverse) {
      const check = (state: import('../../core/storage/repositories').ExtensionStoreSnapshot) => {
        const ledger = state.ledgers.get(partitionId);
        const bm = state.bookmarks.get(partitionId + ':' + postId);
        if (ledger?.mode !== 'EXT_IDB' || ledger.migrationPhase !== 'IDLE') throw Error('FROZEN');
        return bm?.saveId === saveId && bm.mediaSha256s.includes(hash) ? bm : null;
      };
      if (!await backend.read(check, scope)) skip = true;
      else {
        const result = await rpc.invokeRaw('core.mediaBatch', args, link.token);
        if (!result.ok) return result.code === 'INVALID_INPUT' ? defer() : failed();
        const { data, total, digest } = result.data as { data: string; total: number; digest: string };
        const bytes = Uint8Array.from(atob(data), char => char.charCodeAt(0));
        if (bytes.length > CHUNK_BYTES || await sha256(bytes) !== digest || !Number.isSafeInteger(total) || total <= index) return defer();
        current.parts = total;
        await persistPart(hash, index, total, bytes);
        if (index + 1 === total) await backend.transact(state => {
          const bm = check(state);
          if (bm) state.bookmarks.set(partitionId + ':' + postId,
            { ...bm, verifiedMedia: [...new Set([...(bm.verifiedMedia ?? []), hash])] });
        }, scope);
      }
    } else {
      const { bytes, total, ext } = await sourcePart(hash, index);
      current.parts = total;
      const reply = await rpc.invokeRaw('core.mediaBatch', {
        ...args, ext, data: encode(bytes), digest: await sha256(bytes), total,
      }, link.token);
      skip = reply.code === 'STALE_CONTEXT';
      if (!skip && !reply.ok) {
        if (reply.code === 'INVALID_INPUT') return defer();
        return failed();
      }
    }
  } catch (error) {
    if (error instanceof Error && (error.name === 'NotFoundError' || error.message === 'INVALID_MEDIA')) return defer();
    current.index = 0;
    await store(partitionId, link);
    return failed();
  }
  current.index++;
  if (skip || current.index === current.parts) {
    current.queue.shift();
    current.index = 0;
    delete current.parts;
  }
  const left = current.queue.length;
  if (!left && !current.failed?.length) delete link.media;
  await store(partitionId, link);
  const progress = current.index ? ' · 分片 ' + current.index + '/' + current.parts : '';
  return { ok: true, pendingMedia: left, failedMedia: current.failed?.map(item => item.postId), message: '媒体已处理 ' + (current.total - left) + '/' + current.total + progress };
}
