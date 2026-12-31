import { filterKey, handleOf, isSettings } from '@xh/domain';
import type {
  PatchPersonalRequest,
  PatchPersonalResult,
  ProtectedFilterReason,
  SaveRequest,
  SaveResult,
} from '../../../messaging/registry';
import type { Settings } from '@xh/domain';

function parse(text: string, title: string): string[] {
  if (text.length > 64000) throw new Error(title + '过长，请分批精简。');
  const names = new Set<string>();
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    const name = line.trim();
    if (!name || name.startsWith('#')) continue;
    const handle = handleOf(name);
    if (!handle) throw new Error(`${title}第 ${i + 1} 行需要填写单个 @用户名。`);
    names.add(handle);
    if (names.size > 2000) throw new Error(title + '最多支持 2,000 个账号。');
  }
  return [...names];
}

let mutationQueue: Promise<unknown> = Promise.resolve();
function serializeMutation<T>(fn: () => Promise<T>): Promise<T> {
  const next = mutationQueue.then(fn, fn);
  mutationQueue = next.catch(() => {});
  return next;
}

// Restore only a recent, successful write from this worker, never client-supplied membership.
const undos = new Map<string, { target: string; revision: string; before: Settings; until: number }>();

function updateMutes(settings: Settings, muted: Set<string>): Settings {
  if (muted.size) {
    return { ...settings, forYouMuted: [...muted], mutePartitionId: settings.mutePartitionId ?? 'part_' + crypto.randomUUID() };
  }
  const next = { ...settings };
  delete next.forYouMuted;
  delete next.mutePartitionId;
  return next;
}

export async function saveSettings(
  message: unknown,
  write: (key: string, value: Settings) => Promise<void>,
  read?: (key: string) => Promise<unknown>,
): Promise<SaveResult> {
  const m = message as Partial<SaveRequest> | null;
  if (m?.type !== 'filter.save' || typeof m.viewer !== 'string' || m.viewer !== handleOf(m.viewer) ||
      (m.toggleOnly !== undefined && typeof m.toggleOnly !== 'boolean') ||
      (m.activateMutePartition !== undefined && typeof m.activateMutePartition !== 'boolean') ||
      (m.expectedRevision !== undefined && typeof m.expectedRevision !== 'string') ||
      [m.toggleOnly === true, m.activateMutePartition === true, m.removeMute !== undefined].filter(Boolean).length > 1 ||
      typeof m.enabled !== 'boolean' || typeof m.blocked !== 'string' || typeof m.allowed !== 'string') {
    return { ok: false, error: '无法确认账号或设置。' };
  }
  let blocked: string[];
  let allowed: string[];
  try {
    blocked = parse(m.blocked, '过滤名单');
    allowed = parse(m.allowed, '白名单');
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
  const viewer = m.viewer;
  const enabled = m.enabled;
  return serializeMutation(async () => {
    const key = filterKey(viewer);
    const raw = await read?.(key).catch(() => null);
    if (raw !== undefined && !isSettings(raw)) return { ok: false, error: '名单读取异常，未覆盖原设置。' };
    const current: Settings = raw ?? { enabled: false, blocked: [], allowed: [] };
    if ((m.expectedRevision ?? '') !== (current.revision ?? '')) {
      return { ok: false, error: '名单已变化，请刷新后重试。' };
    }
    const muted = new Set(current.forYouMuted);
    let next: Settings;
    if (m.removeMute !== undefined) {
      if (typeof m.removeMute !== 'string' || !muted.delete(m.removeMute)) {
        return { ok: false, error: '未找到指定的自动收起规则。' };
      }
      next = current;
    } else if (m.activateMutePartition === true) {
      if (!current.mutePartitionId) return { ok: false, error: '未找到可用名单。' };
      next = current;
    } else {
      next = m.toggleOnly === true ? { ...current, enabled } : { ...current, enabled, blocked, allowed };
    }
    for (const handle of next.allowed) muted.delete(handle);
    const settings = updateMutes({ ...next, revision: crypto.randomUUID() }, muted);
    try {
      await write(key, settings);
      return { ok: true, settings };
    } catch {
      return { ok: false, error: '本地保存失败，请检查可用空间后重试。' };
    }
  });
}

export async function patchPersonalSettings(
  request: PatchPersonalRequest,
  read: (key: string) => Promise<unknown>,
  write: (key: string, value: Settings, previous: Settings) => Promise<void>,
  protectedReason: ProtectedFilterReason = null,
): Promise<PatchPersonalResult> {
  const viewer = handleOf(request.viewer);
  const target = handleOf(request.handle);
  if (!viewer || viewer !== request.viewer || !target || target !== request.handle) {
    return { ok: false, code: 'INVALID_INPUT', error: '无效的账号标识。' };
  }
  if (target === viewer && request.op.startsWith('add_')) {
    return { ok: false, code: 'INVALID_INPUT', error: '不能将当前登录账号加入过滤或白名单。' };
  }

  return serializeMutation(async () => {
    const key = filterKey(viewer);
    let current: Settings;
    try {
      const raw = await read(key);
      if (raw === undefined) {
        current = { enabled: false, blocked: [], allowed: [] };
      } else if (isSettings(raw)) {
        current = raw;
      } else {
        return { ok: false, code: 'STORAGE_ERROR', error: '本地名单格式异常，请先在工作台核对。' };
      }
    } catch {
      return { ok: false, code: 'STORAGE_ERROR', error: '读取本地名单失败。' };
    }

    const muted = new Set(current.forYouMuted);
    const blockedSet = new Set(current.blocked);
    const allowedSet = new Set(current.allowed);
    const wasBlocked = blockedSet.has(target);
    const wasAllowed = allowedSet.has(target);
    const wasEnabled = current.enabled;
    let nextEnabled = current.enabled;
    let autoEnabled = false;

    let restored: Settings | undefined;
    switch (request.op) {
      case 'add_mute':
        if (!request.postId || request.confirmed !== true || wasAllowed ||
            (protectedReason !== null && protectedReason !== 'unknown')) {
          return { ok: false, code: 'STALE_CONTEXT', error: '此帖已受保护或推荐流已变化，未添加规则。' };
        }
        if (muted.size >= 2000 || muted.has(target)) {
          return { ok: false, code: 'INVALID_INPUT', error: '规则已存在或已达 2,000 个账号上限。' };
        }
        muted.add(target);
        nextEnabled = true;
        autoEnabled = !wasEnabled;
        break;
      case 'remove_mute':
        if (!request.postId || !muted.delete(target)) {
          return { ok: false, code: 'STALE_CONTEXT', error: '自动收起规则已变化，请重试。' };
        }
        break;
      case 'add_block':
        if (!wasBlocked && blockedSet.size >= 2000) {
          return { ok: false, code: 'INVALID_INPUT', error: '个人过滤名单最多支持 2,000 个账号。' };
        }
        blockedSet.add(target);
        allowedSet.delete(target);
        if (!nextEnabled) {
          nextEnabled = true;
          autoEnabled = true;
        }
        break;
      case 'remove_block':
        blockedSet.delete(target);
        break;
      case 'add_allow':
        if (!wasAllowed && allowedSet.size >= 2000) {
          return { ok: false, code: 'INVALID_INPUT', error: '白名单最多支持 2,000 个账号。' };
        }
        muted.delete(target);
        allowedSet.add(target);
        blockedSet.delete(target);
        break;
      case 'remove_allow':
        allowedSet.delete(target);
        break;
      case 'restore_handle': {
        const prior = undos.get(key);
        if (!prior || prior.target !== target || prior.until < Date.now() ||
            prior.revision !== request.restore?.undoId || prior.revision !== current.revision) {
          return { ok: false, code: 'STALE_CONTEXT', error: '撤销已失效，请在工作台核对当前名单。' };
        }
        restored = prior.before;
        break;
      }
    }

    const revision = crypto.randomUUID();
    const nextSettings: Settings = {
      ...(restored ?? updateMutes({
        ...current, enabled: nextEnabled, blocked: [...blockedSet], allowed: [...allowedSet],
      }, muted)),
      revision,
    };

    try {
      await write(key, nextSettings, current);
      undos.delete(key);
      if (!restored) {
        for (const [k, prior] of undos) if (prior.until < Date.now()) undos.delete(k);
        if (undos.size >= 16) undos.delete(undos.keys().next().value!);
        undos.set(key, { target, revision, before: current, until: Date.now() + 10_000 });
      }
      return {
        ok: true,
        settings: nextSettings,
        snapshot: { undoId: revision, wasBlocked, wasAllowed, wasEnabled, autoEnabled },
        protectedReason,
      };
    } catch (error) {
      if (error instanceof Error && (error.message === 'LOCKED' || error.message === 'STALE_CONTEXT')) {
        return { ok: false, code: 'STALE_CONTEXT', error: error.message === 'LOCKED'
          ? '请先在工作台确认本次会话的自动收起名单。' : '账号或原帖已变化，未修改名单。' };
      }
      return { ok: false, code: 'STORAGE_ERROR', error: '本地保存失败，请检查可用空间后重试。' };
    }
  });
}
