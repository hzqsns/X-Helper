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

export async function saveSettings(
  message: unknown,
  write: (key: string, value: Settings) => Promise<void>,
  read?: (key: string) => Promise<unknown>,
): Promise<SaveResult> {
  const m = message as Partial<SaveRequest> | null;
  if (m?.type !== 'filter.save' || typeof m.viewer !== 'string' || m.viewer !== handleOf(m.viewer) ||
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
    let subscribedBlocked: string[] | undefined;
    if (read) {
      try {
        const existing = await read(key);
        if (isSettings(existing) && existing.subscribedBlocked) {
          subscribedBlocked = existing.subscribedBlocked;
        }
      } catch {
        /* Proceed with personal lists write */
      }
    }
    const settings: Settings = {
      enabled,
      blocked,
      allowed,
      ...(subscribedBlocked ? { subscribedBlocked } : {}),
    };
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
  write: (key: string, value: Settings) => Promise<void>,
  protectedReason: ProtectedFilterReason = null,
): Promise<PatchPersonalResult> {
  const viewer = handleOf(request.viewer);
  const target = handleOf(request.handle);
  if (!viewer || viewer !== request.viewer || !target || target !== request.handle) {
    return { ok: false, code: 'INVALID_INPUT', error: '无效的账号标识。' };
  }
  if (target === viewer && (request.op === 'add_block' || request.op === 'add_allow')) {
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

    const blockedSet = new Set(current.blocked);
    const allowedSet = new Set(current.allowed);
    const wasBlocked = blockedSet.has(target);
    const wasAllowed = allowedSet.has(target);
    const wasEnabled = current.enabled;
    let nextEnabled = current.enabled;
    let autoEnabled = false;

    switch (request.op) {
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
        allowedSet.add(target);
        blockedSet.delete(target);
        break;
      case 'remove_allow':
        allowedSet.delete(target);
        break;
      case 'restore_handle': {
        const snap = request.restore;
        if (!snap) return { ok: false, code: 'INVALID_INPUT', error: '缺少撤销快照。' };
        if (snap.wasBlocked) {
          if (blockedSet.size < 2000) blockedSet.add(target);
        } else {
          blockedSet.delete(target);
        }
        if (snap.wasAllowed) {
          if (allowedSet.size < 2000) allowedSet.add(target);
        } else {
          allowedSet.delete(target);
        }
        if (snap.autoEnabled && !snap.wasEnabled && blockedSet.size === 0) {
          nextEnabled = false;
        }
        break;
      }
    }

    const nextSettings: Settings = {
      enabled: nextEnabled,
      blocked: [...blockedSet],
      allowed: [...allowedSet],
      ...(current.subscribedBlocked ? { subscribedBlocked: current.subscribedBlocked } : {}),
    };

    try {
      await write(key, nextSettings);
      return {
        ok: true,
        settings: nextSettings,
        snapshot: { wasBlocked, wasAllowed, wasEnabled, autoEnabled },
        protectedReason,
      };
    } catch {
      return { ok: false, code: 'STORAGE_ERROR', error: '本地保存失败，请检查可用空间后重试。' };
    }
  });
}
