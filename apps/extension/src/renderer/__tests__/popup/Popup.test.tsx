// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import type { LibraryReply, LibraryRequest } from '../../../messaging/registry';
import { Popup } from '../../popup/Popup';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface MockEnvState {
  viewer: string | null;
  tabId: number;
  post: { postId: string; authorHandle: string; text: string } | null;
  listReply: LibraryReply;
  createReply: LibraryReply;
  saveHandler: (req: LibraryRequest) => LibraryReply | Promise<LibraryReply>;
  requests: LibraryRequest[];
  local?: Record<string, unknown>;
}

function installChromeMock(env: MockEnvState) {
  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: {
      getURL: (page: string) => `chrome-extension://testext/${page}`,
      sendMessage: vi.fn(async (msg: unknown) => {
        const req = msg as LibraryRequest;
        if (req?.type === 'library') {
          env.requests.push(req);
          if (req.action === 'list') return env.listReply;
          if (req.action === 'create') return env.createReply;
          if (req.action === 'save') return await env.saveHandler(req);
        }
        return { ok: false, message: 'unsupported' };
      }),
    },
    storage: {
      local: {
        get: vi.fn(async () => env.local ?? {}),
      },
    },
    tabs: {
      query: vi.fn(async () => [{ id: env.tabId, url: 'https://x.com/mori/status/1234' }]),
      sendMessage: vi.fn(async (_tabId: number, msg: { type?: string; viewer?: string }) => {
        if (msg.type === 'filter.viewer') return env.viewer;
        if (msg.type === 'library.snapshot') {
          if (!env.viewer || msg.viewer !== env.viewer) return null;
          return env.post;
        }
        if (msg.type === 'filter.visibility') return { showing: false, count: 0 };
        return null;
      }),
      create: vi.fn(async () => ({})),
    },
  };
}

async function flush() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('Popup quickSaveCurrentPost partition safety & reconciliation truth (P1-01 & P1-02)', () => {
  let env: MockEnvState;

  beforeEach(() => {
    env = {
      viewer: 'alice',
      tabId: 11,
      post: { postId: '1234', authorHandle: 'mori', text: 'Local bridge post' },
      listReply: { ok: true, message: 'ok', partitions: [] },
      createReply: {
        ok: true,
        createdPartitionId: 'part_01alice_created01',
        message: 'created',
        partitions: [{ partitionId: 'part_01alice_created01', displayHandle: 'alice', mode: 'EXT_IDB' }],
      },
      saveHandler: req => ({
        ok: true,
        saveOutcome: 'saved_current',
        savedPostId: req.expectedPostId ?? '1234',
        message: '已保存到本机',
      }),
      requests: [],
    };
    installChromeMock(env);
  });

  it('reads back a changed toggle on a lost receipt without another write', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<Popup />));
    await flush();
    const toggle = host.querySelector<HTMLInputElement>('[role=switch]')!;
    vi.mocked(chrome.runtime.sendMessage).mockClear().mockRejectedValueOnce(new Error('Message port closed'));
    env.local = { 'filter.v1.alice': { enabled: true, blocked: [], allowed: [] } };
    await act(async () => toggle.click());
    await flush();
    expect(host.textContent).toContain('已重新读取本机设置');
    expect(toggle.checked).toBe(true);
    expect(chrome.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'filter.save' }));
    await act(async () => root.unmount());
  });

  it('isolates a filter read failure from the verified account and bookmark actions', async () => {
    vi.mocked(chrome.storage.local.get).mockRejectedValueOnce(new Error('local read failed'));
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<Popup />));
    await flush();
    expect(host.textContent).toContain('@alice');
    expect(host.textContent).toContain('无法读取过滤名单');
    expect(host.querySelector<HTMLInputElement>('[role=switch]')?.disabled).toBe(true);
    const save = [...host.querySelectorAll('button')].find(b => b.textContent === '保存当前原帖');
    expect(save?.disabled).toBe(false);
    await act(async () => root.unmount());
  });

  it('never creates a new partition when listing partitions fails (P1-01)', async () => {
    env.listReply = { ok: false, message: '本机资料库打开失败' };
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<Popup />);
    });
    await flush();

    env.requests.length = 0;
    const saveBtn = [...container.querySelectorAll('button')].find(b => b.textContent === '保存当前原帖')!;
    await act(async () => {
      saveBtn.click();
    });
    await flush();

    expect(env.requests.map(r => r.action)).toEqual(['list']);
    expect(saveBtn.textContent).toBe('保存当前原帖');
    expect(container.textContent).toContain('本机资料库打开失败');

    await act(async () => root.unmount());
  });

  it('creates and uses createdPartitionId when zero partitions exist, and saves directly when unique (P1-01)', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<Popup />);
    });
    await flush();

    env.requests.length = 0;
    const saveBtn = [...container.querySelectorAll('button')].find(b => b.textContent === '保存当前原帖')!;
    await act(async () => {
      saveBtn.click();
    });
    await flush();

    expect(env.requests.map(r => r.action)).toEqual(['list', 'create', 'save']);
    expect(env.requests[2]?.partitionId).toBe('part_01alice_created01');
    expect(saveBtn.textContent).toBe('已保存到本机');

    await act(async () => root.unmount());
  });

  it('keeps ambiguous receipts separate from a confirmed save and a definite failure', async () => {
    env.listReply = { ok: true, message: 'ok', partitions: [
      { partitionId: 'part_alice_shared', displayHandle: 'alice', mode: 'SHARED_SQLITE' },
    ] };
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<Popup />));
    const save = [...host.querySelectorAll('button')].find(b => b.textContent === '保存当前原帖')!;
    const status = host.querySelector('[role="status"]')!;
    expect(status.textContent).toBe('与桌面共享');
    env.saveHandler = () => ({ ok: true, saveOutcome: 'saved_current', savedPostId: '111', message: '已保存到本机' });
    await act(async () => save.click());
    expect(host.textContent).not.toContain('已保存到本机');
    expect(status.textContent).toContain('状态待核对');
    env.saveHandler = async () => { throw new Error('lost reply'); };
    await act(async () => save.click());
    expect(status.textContent).toContain('状态待核对');
    expect(save.textContent).toBe('保存当前原帖');
    const message = '桌面服务已退出，本机未保存。启动 X-Helper 后可重试';
    env.saveHandler = () => ({ ok: false, saveOutcome: 'failed', message });
    await act(async () => save.click());
    expect(status.textContent).toBe(message);
    expect(save.textContent).toBe('保存当前原帖');
    expect(env.requests.filter(r => r.action === 'save')).toHaveLength(3);
    await act(async () => root.unmount());
  });

  it('moves focus to the library choice and back on Escape without saving', async () => {
    env.listReply = { ok: true, message: 'ok', requiresExplicitSelection: true, partitions: [
      { partitionId: 'part_alice_local', displayHandle: 'alice', mode: 'EXT_IDB' },
    ] };
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<Popup />));
    const save = [...host.querySelectorAll('button')].find(b => b.textContent === '保存当前原帖')!;
    save.focus();
    await act(async () => save.click());
    const select = host.querySelector('select')!;
    expect(document.activeElement).toBe(select);
    await act(async () => {
      select.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(host.querySelector('select')).toBeNull();
    expect(document.activeElement).toBe(save);
    expect(env.requests.every(req => req.action === 'list')).toBe(true);
    await act(async () => root.unmount());
  });

  it('never creates or saves when the only same-handle library was filtered out', async () => {
    env.listReply = { ok: true, message: 'ok', requiresExplicitSelection: true, partitions: [] };
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<Popup />));
    const save = [...host.querySelectorAll('button')].find(b => b.textContent === '保存当前原帖')!;
    await act(async () => save.click());
    expect(env.requests.map(r => r.action)).toEqual(['list', 'list']);
    expect(host.querySelector('[role="status"]')?.textContent).toContain('请先核实 X 账号');
    expect(host.querySelector('select')).toBeNull();
    expect(save.textContent).toBe('保存当前原帖');
    await act(async () => root.unmount());
  });

  it('requires explicit selection even for a single remaining candidate and rechecks it on confirmation', async () => {
    const candidate = { partitionId: 'part_alice_local', displayHandle: 'alice', mode: 'EXT_IDB' };
    env.listReply = { ok: true, message: 'ok', requiresExplicitSelection: true, partitions: [candidate] };
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<Popup />));
    const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent === label)!;
    const choose = async () => {
      await act(async () => button('保存当前原帖').click());
      const select = host.querySelector<HTMLSelectElement>('select[aria-label="选择目标资料库"]')!;
      expect(select.value).toBe('');
      expect(button('确认保存').disabled).toBe(true);
      await act(async () => {
        select.value = candidate.partitionId;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(button('确认保存').disabled).toBe(false);
      expect(env.requests.every(r => r.action === 'list')).toBe(true);
    };
    await choose();
    env.listReply.partitions = [];
    await act(async () => button('确认保存').click());
    expect(host.querySelector('select')).toBeNull();
    expect(host.textContent).toContain('请先核实 X 账号');
    env.listReply.partitions = [candidate];
    await choose();
    await act(async () => button('确认保存').click());
    expect(env.requests.map(r => r.action)).toEqual(['list', 'list', 'list', 'list', 'list', 'save']);
    expect(env.requests.at(-1)?.partitionId).toBe(candidate.partitionId);
    expect(host.textContent).toContain('已保存到本机');
    await act(async () => root.unmount());
  });

  it('guides a deleted post to the library for explicit confirmation without forwarding a restore capability', async () => {
    env.listReply = { ok: true, message: 'ok', partitions: [
      { partitionId: 'part_alice_local', displayHandle: 'alice', mode: 'EXT_IDB', verified: true },
    ] };
    env.saveHandler = () => ({ ok: false, message: '需要确认',
      restoreTarget: { postId: '1234', authorityEpoch: 1, deletedSaveId: 'old_generation' } });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<Popup />));
    const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent === label)!;
    await act(async () => button('保存当前原帖').click());
    expect(host.textContent).toContain('此帖已从本机删除');
    expect(host.textContent).toContain('再确认「重新保存到本机」');
    expect(host.textContent).not.toContain('已保存到本机');
    await act(async () => button('工作台「我的收藏」').click());
    expect(chrome.tabs.create).toHaveBeenCalledWith({
      url: 'chrome-extension://testext/workbench.html?tabId=11&viewer=alice&section=library',
    });
    expect(env.requests.map(r => r.action)).toEqual(['list', 'list', 'save']);
    env.post = null;
    await act(async () => button('保存当前原帖').click());
    expect(host.textContent).not.toContain('重新保存到本机');
    await act(async () => root.unmount());
  });

  it('requires explicit partition selection on multiple same-handle partitions regardless of order, supports cancel, and aborts on account/post switch (P1-01)', async () => {
    const part1 = { partitionId: 'part_01alice_aaaa1111', displayHandle: 'alice', mode: 'EXT_IDB' };
    const part2 = { partitionId: 'part_02alice_bbbb2222', displayHandle: 'alice', mode: 'SHARED_SQLITE' };
    // Test swapped order as well
    env.listReply = { ok: true, message: 'ok', partitions: [part2, part1] };

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<Popup />);
    });
    await flush();

    env.requests.length = 0;
    const saveBtn = [...container.querySelectorAll('button')].find(b => b.textContent === '保存当前原帖')!;
    await act(async () => {
      saveBtn.click();
    });
    await flush();

    // Must NOT guess or write before explicit selection!
    expect(env.requests.filter(r => r.action === 'save')).toHaveLength(0);
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="选择目标资料库"]')!;
    expect(select).toBeTruthy();
    expect(select.textContent).toContain('尾号 bbbb2222');
    expect(select.textContent).toContain('尾号 aaaa1111');

    // 1. Cancel writes 0 records
    const cancelBtn = [...container.querySelectorAll('button')].find(b => b.textContent === '取消')!;
    await act(async () => {
      cancelBtn.click();
    });
    await flush();
    expect(container.querySelector('select[aria-label="选择目标资料库"]')).toBeNull();
    expect(env.requests.filter(r => r.action === 'save')).toHaveLength(0);

    // 2. Re-open selector, select the second option (part1), and confirm -> writes ONLY to part1
    await act(async () => {
      saveBtn.click();
    });
    await flush();
    const selectAgain = container.querySelector<HTMLSelectElement>('select[aria-label="选择目标资料库"]')!;
    await act(async () => {
      selectAgain.value = part1.partitionId;
      selectAgain.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const confirmBtn = [...container.querySelectorAll('button')].find(b => b.textContent === '确认保存')!;
    await act(async () => {
      confirmBtn.click();
    });
    await flush();

    const saves = env.requests.filter(r => r.action === 'save');
    expect(saves).toHaveLength(1);
    expect(saves[0]?.partitionId).toBe('part_01alice_aaaa1111');
    expect(saveBtn.textContent).toBe('已保存到本机');

    // 3. Re-open selector, switch post before confirming -> aborts with 0 new writes!
    env.requests.length = 0;
    await act(async () => {
      saveBtn.click();
    });
    await flush();
    const selectThird = container.querySelector<HTMLSelectElement>('select[aria-label="选择目标资料库"]')!;
    await act(async () => {
      selectThird.value = part2.partitionId;
      selectThird.dispatchEvent(new Event('change', { bubbles: true }));
    });
    env.post = { postId: '9999', authorHandle: 'bob', text: 'Switched post' };
    const confirmThird = [...container.querySelectorAll('button')].find(b => b.textContent === '确认保存')!;
    await act(async () => {
      confirmThird.click();
    });
    await flush();
    expect(env.requests.filter(r => r.action === 'save')).toHaveLength(0);
    expect(container.textContent).toContain('原帖已变化');

    await act(async () => root.unmount());
  });

  it('never marks current post as saved when save response only reconciled an old mutation or was superseded (P1-02)', async () => {
    env.listReply = {
      ok: true,
      message: 'ok',
      partitions: [{ partitionId: 'part_shared_0001', displayHandle: 'alice', mode: 'SHARED_SQLITE' }],
    };
    let attempt = 0;
    env.saveHandler = () => {
      attempt += 1;
      if (attempt === 1) {
        return {
          ok: false,
          saveOutcome: 'reconciled_not_found',
          message: '暂未查到上次请求，当前原帖尚未保存，请再次点击保存',
        };
      }
      if (attempt === 2) {
        return {
          ok: false,
          saveOutcome: 'reconciled_applied',
          reconciledPostId: '1001',
          message: '已核对上次保存请求；当前原帖本次未重新写入，如需保存本帖请再次点击',
        };
      }
      return {
        ok: true,
        saveOutcome: 'saved_current',
        savedPostId: '1234',
        message: '已保存到本机',
      };
    };

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<Popup />);
    });
    await flush();

    const getSaveBtn = () =>
      [...container.querySelectorAll('button')].find(b =>
        b.textContent === '保存当前原帖' || b.textContent === '已保存到本机',
      )!;

    // Attempt 1: reconciled_not_found -> button MUST remain "保存当前原帖"
    await act(async () => {
      getSaveBtn().click();
    });
    await flush();
    expect(getSaveBtn().textContent).toBe('保存当前原帖');
    expect(container.textContent).toContain('尚未保存');

    // Attempt 2: reconciled_applied for post 1001 while viewing 1234 -> button MUST remain "保存当前原帖"
    await act(async () => {
      getSaveBtn().click();
    });
    await flush();
    expect(getSaveBtn().textContent).toBe('保存当前原帖');

    // Attempt 3: real save of current post 1234 -> button transitions to "已保存到本机"
    await act(async () => {
      getSaveBtn().click();
    });
    await flush();
    expect(getSaveBtn().textContent).toBe('已保存到本机');

    await act(async () => root.unmount());
  });
});
