// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import type { LibraryReply, LibraryRequest } from '../../../messaging/registry';
import { Library } from '../../popup/Library';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
  vi.unstubAllGlobals();
});

describe('F06/F08 explicit read action in bookmark details', () => {
  const partitionId = 'part_alice_local';
  const selector = '[data-testid="xh-library-mark-read"]';

  async function mount(mark: () => Promise<LibraryReply>) {
    const requests: LibraryRequest[] = [];
    let readId: string | undefined;
    const sendMessage = async (request: LibraryRequest): Promise<LibraryReply> => {
      requests.push(request);
      if (request.action === 'list') return { ok: true, message: 'ok',
        partitions: [{ partitionId, displayHandle: 'alice', mode: 'EXT_IDB' }] };
      if (request.action === 'search') return { ok: true, message: 'ok', authorityEpoch: 3, items: [
        { postId: '100', text: 'Archived', read: readId === '100',
          bookmarkStatus: readId === '100' ? 'read' : 'archived', saveId: 'save_100' },
        { postId: '101', text: 'Selected', read: readId === '101',
          bookmarkStatus: readId === '101' ? 'read' : 'unread', saveId: 'save_101' },
        { postId: '102', text: 'Missing generation', read: false, bookmarkStatus: 'unread' },
      ] };
      if (request.action !== 'markRead') throw Error('Unexpected action');
      const reply = await mark();
      if (reply.ok) readId = request.postId;
      return reply;
    };
    vi.stubGlobal('chrome', { runtime: { sendMessage } });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<Library viewer="alice" sourceTabId={7} />));
    await act(async () => {
      host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    const select = async (index: number) => {
      await act(async () => host.querySelectorAll<HTMLButtonElement>('.xh-ext-flat-item')[index]!.click());
    };
    return { host, root, requests, select };
  }

  it.each([
    { expectedStatus: 'unread', index: 1, postId: '101', label: '未读收藏' },
    { expectedStatus: 'archived', index: 0, postId: '100', label: '已归档收藏' },
  ])('submits the displayed $expectedStatus status once on double-click and refreshes the selected post', async ({
    expectedStatus, index, postId, label,
  }) => {
    const { host, root, requests, select } = await mount(async () => ({ ok: true, message: '成功' }));
    expect(host.textContent).toContain('已归档收藏');
    await select(2);
    expect(host.querySelector(selector)).toBeNull();
    await select(index);
    expect(host.textContent).toContain(label);
    expect(requests.map(r => r.action)).toEqual(['list', 'search']);
    const mark = host.querySelector<HTMLButtonElement>(selector)!;
    expect(mark.textContent).toBe('标为已读');
    await act(async () => {
      mark.click();
      mark.click();
    });
    expect(requests.map(r => r.action)).toEqual(['list', 'search', 'markRead', 'search']);
    expect(requests[2]).toEqual({ type: 'library', action: 'markRead', viewer: 'alice', sourceTabId: 7,
      partitionId, authorityEpoch: 3, postId, saveId: `save_${postId}`, expectedStatus });
    expect(host.textContent).toContain('已读收藏');
    expect(host.querySelector(selector)).toBeNull();
    expect(host.querySelector('.xh-ext-flat-item[aria-current=true]')).not.toBeNull();
    expect(host.querySelector('[aria-current=true] .xh-status-dot')).toBeNull();
    await act(async () => root.unmount());
  });

  it('clears stale content on rejection and reports an unknown outcome without retrying on disconnect', async () => {
    for (const disconnected of [false, true]) {
      const { host, root, requests, select } = await mount(async () => {
        if (disconnected) throw Error('offline');
        return { ok: false, message: '无法核实当前账号' };
      });
      await select(1);
      await act(async () => host.querySelector<HTMLButtonElement>(selector)!.click());
      expect(host.querySelector('[role=alert]')?.textContent).toContain(disconnected ? '待核对' : '无法核实当前账号');
      expect(host.textContent).not.toContain('Selected');
      expect(requests.map(r => r.action)).toEqual(['list', 'search', 'markRead']);
      await act(async () => root.unmount());
    }
  });

  it('discards a pending reply after a source tab switch even with the same handle', async () => {
    let resolveMark!: (reply: LibraryReply) => void;
    const { host, root, requests, select } = await mount(() => new Promise(resolve => { resolveMark = resolve; }));
    await select(1);
    const button = host.querySelector<HTMLButtonElement>(selector)!;
    await act(async () => button.click());
    expect(button.disabled).toBe(true);
    await act(async () => root.render(<Library viewer="alice" sourceTabId={8} />));
    await act(async () => resolveMark({ ok: true, message: '成功' }));
    expect(requests.map(r => r.action)).toEqual(['list', 'search', 'markRead', 'list']);
    expect(host.textContent).not.toContain('Selected');
    expect(host.textContent).not.toContain('已读收藏');
    await act(async () => root.unmount());
  });
});

const digestSelector = '[data-testid="xh-library-daily-digest"]';
const digestItem = (postId: string) => ({
  postId, text: `未读正文 ${postId}`, authorHandle: 'mori', read: false,
  bookmarkStatus: 'unread' as const, saveId: `save_${postId}`,
});

it('AC-F06-05 scopes the digest to a verified empty search and opens off-page items without changing their state', async () => {
  const local = 'part_alice_local';
  const legacy = 'part_alice_legacy';
  const requests: LibraryRequest[] = [];
  let archived = false;
  const sendMessage = async (req: LibraryRequest): Promise<LibraryReply> => {
    requests.push(req);
    if (req.action === 'list') return { ok: true, message: 'ok', partitions: [
      { partitionId: local, displayHandle: 'alice', mode: 'EXT_IDB', verified: true },
      { partitionId: legacy, displayHandle: 'alice', mode: 'EXT_IDB' },
    ] };
    if (req.action === 'archive') {
      archived = true;
      return { ok: true, message: 'ok' };
    }
    if (req.action !== 'search') throw Error('Unexpected action');
    // Even a stale or overlong queue must not expose unrelated items.
    return { ok: true, message: 'ok', authorityEpoch: 3,
      items: [digestItem('101')],
      dailyDigest: archived ? [] : [
        { ...digestItem('100'), read: true, bookmarkStatus: 'read' },
        ...['101', '102', '103', '104'].map(digestItem),
      ] };
  };
  vi.stubGlobal('chrome', { runtime: { sendMessage } });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const digest = () => host.querySelector<HTMLDetailsElement>(digestSelector);
  const detail = () => host.querySelector('[aria-label="收藏详情"]')!;
  const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent === label);
  const choose = (value: string) => act(async () => {
    const select = host.querySelector('select')!;
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const type = (value: string) => act(async () => {
    const input = host.querySelector('input')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const search = () => act(async () => {
    host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await act(async () => root.render(<Library viewer="alice" sourceTabId={7} />));
  expect(digest()).toBeNull();
  expect(host.querySelector('form')).toBeNull();
  await act(async () => button('新建已核实的本机资料库')!.click());
  expect(host.textContent).toContain('账号改名或已导入同一账号的档案时会重新关联原资料库，不会合并其他资料库');
  await choose(local);
  expect(digest()).toBeNull();
  expect(requests.map(r => r.action)).toEqual(['list']);
  await search();
  expect(digest()!.open).toBe(false);
  expect(digest()!.querySelector('summary')!.textContent).toContain('每日回顾');
  await act(async () => digest()!.querySelector('summary')!.click());
  expect(digest()!.open).toBe(true);
  const rows = digest()!.querySelectorAll('button');
  expect(rows).toHaveLength(3);
  expect(rows[0]!.textContent).toContain('101');
  expect(rows[2]!.textContent).toContain('103');
  await act(async () => button('删除收藏')!.click());
  expect(button('确认删除')).toBeTruthy();
  const narrow = window.matchMedia('(max-width: 820px)');
  vi.spyOn(narrow, 'matches', 'get').mockReturnValue(true);
  vi.spyOn(window, 'matchMedia').mockReturnValue(narrow);
  const scroll = vi.spyOn(detail(), 'scrollIntoView');
  await act(async () => rows[1]!.click());
  expect(button('确认删除')).toBeUndefined();
  expect(detail().textContent).toContain('未读正文 102');
  expect(document.activeElement).toBe(detail());
  expect(scroll).toHaveBeenCalledOnce();
  expect(requests.map(r => r.action)).toEqual(['list', 'search']);
  await type('private draft');
  await act(async () => button('归档')!.click());
  expect(requests[2]).toMatchObject({ action: 'archive', viewer: 'alice', partitionId: local,
    postId: '102', saveId: 'save_102', expectedStatus: 'unread', authorityEpoch: 3, sourceTabId: 7 });
  expect(requests[3]).toMatchObject({ action: 'search', partitionId: local, query: '' });
  expect(digest()).toBeNull();
  expect(detail().textContent).not.toContain('102');
  archived = false;
  await search();
  expect(digest()).toBeNull();
  await choose(legacy);
  expect(host.querySelector('input')!.value).toBe('');
  expect(host.textContent).not.toContain('未读正文');
  await search();
  expect(digest()).toBeNull();
  await choose(local);
  await search();
  expect(digest()).toBeTruthy();
  await type('private draft');
  await act(async () => root.render(<Library viewer="alice" sourceTabId={8} />));
  expect(digest()).toBeNull();
  expect(host.textContent).not.toContain('未读正文');
  await choose(local);
  expect(host.querySelector('input')!.value).toBe('');
  await act(async () => root.unmount());
});

it.each([
  { event: 'focus', verified: true },
  { event: 'visibilitychange', verified: true },
  { event: 'focus', verified: false },
  { event: 'visibilitychange', verified: false },
])('masks local results on $event and rejects late replies from the same tab (verified=$verified)', async ({ event, verified }) => {
  const partitionId = 'part_alice_local';
  const item = digestItem('103');
  // An imported archive can bind recall.ownerAccountId without granting bookmark management.
  const data: LibraryReply = verified
    ? { ok: true, message: 'ok', authorityEpoch: 3, items: [item], dailyDigest: [item] }
    : { ok: true, message: 'ok', items: [{ ...item, saveId: undefined }] };
  let searches = 0;
  let delayed!: (reply: LibraryReply) => void;
  const sendMessage = async (req: LibraryRequest): Promise<LibraryReply> => {
    if (req.action === 'list') return { ok: true, message: 'ok', partitions: [
      { partitionId, displayHandle: 'alice', mode: 'EXT_IDB', ...(verified ? { verified: true } : {}) },
    ] };
    if (req.action !== 'search') throw Error('Unexpected action');
    searches++;
    if (searches === 1) return data;
    if (searches === 2) return new Promise(resolve => { delayed = resolve; });
    if (searches === 3) throw Error('Transport interrupted');
    return { ok: false, message: '无法核实当前账号', code: 'STALE_CONTEXT' };
  };
  vi.stubGlobal('chrome', { runtime: { sendMessage } });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent === label)!;
  await act(async () => root.render(<Library viewer="alice" sourceTabId={7} />));
  await act(async () => {
    host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  if (verified) {
    await act(async () => button('删除收藏').click());
    expect(button('确认删除')).toBeTruthy();
  } else {
    expect(button('删除收藏')).toBeUndefined();
    expect(host.querySelector('[aria-label="管理收藏"]')).toBeNull();
  }
  const input = host.querySelector('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'private draft');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(input.value).toBe('private draft');
  expect(host.textContent).toContain(item.text);
  if (event === 'visibilitychange') {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => { document.dispatchEvent(new Event(event)); });
    expect(searches).toBe(1);
    expect(host.textContent).not.toContain(item.text);
    expect(input.value).toBe('');
    visibility.mockReturnValue('visible');
    await act(async () => { document.dispatchEvent(new Event(event)); });
  } else {
    await act(async () => { window.dispatchEvent(new Event(event)); });
  }
  expect(searches).toBe(2);
  expect(input.value).toBe('');
  expect(host.textContent).toContain('正在核实当前账号');
  expect(host.textContent).not.toContain(item.text);
  expect(button('确认删除')).toBeUndefined();
  expect(host.querySelector(digestSelector)).toBeNull();
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(host.textContent).not.toContain(item.text);
  expect(input.value).toBe('');
  await act(async () => button('重试').click());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('无法核实当前账号');
  expect(host.querySelector('select')!.value).toBe('');
  await act(async () => delayed(data));
  expect(host.textContent).not.toContain(item.text);
  expect(host.querySelector(digestSelector)).toBeNull();
  await act(async () => root.unmount());
});

it.each([true, false])('only restores a pending local query after a successful recheck (success=%s)', async success => {
  const partitionId = 'part_alice_local';
  let delayed!: (reply: LibraryReply) => void;
  let searches = 0;
  const sendMessage = async (req: LibraryRequest): Promise<LibraryReply> => {
    if (req.action === 'list') return { ok: true, message: '', partitions: [
      { partitionId, displayHandle: 'alice', mode: 'EXT_IDB' },
    ] };
    if (req.action !== 'search') throw Error('Unexpected action');
    if (++searches === 1) return new Promise(resolve => { delayed = resolve; });
    return success
      ? { ok: true, message: '', items: [{ postId: '105', read: false, text: '当前收藏' }] }
      : { ok: false, message: '本机资料库读取失败' };
  };
  vi.stubGlobal('chrome', { runtime: { sendMessage } });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<Library viewer="alice" sourceTabId={7} />));
  const input = host.querySelector('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'private query');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  await act(async () => delayed({ ok: true, message: '', items: [digestItem('104')] }));
  expect(searches).toBe(2);
  expect(input.value).toBe(success ? 'private query' : '');
  expect(host.textContent).not.toContain('未读正文');
  expect(host.textContent).toContain(success ? '当前收藏' : '本机资料库读取失败');
  expect(host.querySelector('[aria-label="管理收藏"]')).toBeNull();
  await act(async () => root.unmount());
});

it('requires a fresh restore prompt after returning from X and only confirms the latest deleted save', async () => {
  const partitionId = 'part_alice_local';
  const requests: LibraryRequest[] = [];
  let delayed!: (reply: LibraryReply) => void;
  const restore = (deletedSaveId: string): LibraryReply => ({ ok: false, message: '已删除',
    restoreTarget: { postId: '1234', deletedSaveId, authorityEpoch: 3 } });
  const sendMessage = async (req: LibraryRequest): Promise<LibraryReply> => {
    requests.push(req);
    if (req.action === 'list') return { ok: true, message: 'ok', partitions: [
      { partitionId, displayHandle: 'alice', mode: 'EXT_IDB', verified: true },
    ] };
    if (req.action === 'save') return requests.length === 2
      ? new Promise(resolve => { delayed = resolve; }) : restore('latest');
    if (req.action === 'restoreBookmark') return { ok: true, message: '已重新保存到本机' };
    throw Error('Unexpected action');
  };
  vi.stubGlobal('chrome', { runtime: { sendMessage } });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent === label)!;
  await act(async () => root.render(<Library viewer="alice" sourceTabId={7} />));
  await act(async () => button('保存当前原帖').click());
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  await act(async () => delayed(restore('old')));
  expect(button('重新保存到本机')).toBeUndefined();
  await act(async () => button('保存当前原帖').click());
  expect(button('重新保存到本机')).toBeTruthy();
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(button('重新保存到本机')).toBeUndefined();
  await act(async () => button('保存当前原帖').click());
  await act(async () => button('重新保存到本机').click());
  expect(requests.filter(req => req.action === 'restoreBookmark')).toEqual([
    { type: 'library', viewer: 'alice', sourceTabId: 7, partitionId, action: 'restoreBookmark',
      postId: '1234', deletedSaveId: 'latest', authorityEpoch: 3 },
  ]);
  await act(async () => root.unmount());
});

describe('Library first-migration disclosure & confirmation dialog (P1-05)', () => {
  it('keeps a new library local through a rejected and then approved pairing without starting migration', async () => {
    const requests: LibraryRequest[] = [];
    const partitionId = 'part_local_1234abcd';
    let approve = false;
    const sendMessage = async (request: LibraryRequest): Promise<LibraryReply> => {
      requests.push(request);
      switch (request.action) {
        case 'list':
          return { ok: true, partitions: [], message: '请选择本次操作的账号分区' };
        case 'create':
          return { ok: true, createdPartitionId: partitionId, message: '已创建新的账号资料库',
            partitions: [{ partitionId, displayHandle: 'alice', mode: 'EXT_IDB', paired: false }] };
        case 'pair':
          return { ok: approve, message: approve ? '已配对，存储位置保持不变' : '未获授权' };
        default:
          throw new Error('unexpected request');
      }
    };
    vi.stubGlobal('chrome', { runtime: { sendMessage } });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent === label)!;
    await act(async () => root.render(<Library viewer="alice" sourceTabId={7} mode="pairing" />));
    expect(host.textContent).toContain('为 @alice 新建资料库');
    expect(host.textContent).not.toContain('账号分区');
    expect(button('连接桌面')).toBeUndefined();
    await act(async () => button('新建资料库').click());
    expect(host.textContent).toContain('尾号 1234abcd');
    expect(host.textContent).toContain('确认配对不会改变存储位置');
    expect(host.textContent).toContain('回顾管理默认关闭');
    expect(button('连接桌面').disabled).toBe(true);
    expect(button('切换到桌面共享').disabled).toBe(true);
    const name = host.querySelector<HTMLInputElement>('[aria-label="浏览器配置名称"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, '阅读 Chrome');
      name.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => button('连接桌面').click());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('未获授权');
    expect(button('切换到桌面共享').disabled).toBe(true);

    approve = true;
    await act(async () => button('连接桌面').click());
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('output')?.textContent).toBe('已配对，存储位置保持不变');
    expect(host.textContent).toContain('资料保存在浏览器');
    expect(button('切换到桌面共享').disabled).toBe(false);
    expect(requests.map(req => req.action)).toEqual(['list', 'create', 'pair', 'pair']);
    expect(requests.at(-1)).toMatchObject({ partitionId, viewer: 'alice', sourceTabId: 7, profileLabel: '阅读 Chrome' });
    await act(async () => root.unmount());
  });

  it('displays verified scope disclosure before first migration, makes zero migrate calls on cancel, and sends confirmMigration:true on confirm', async () => {
    const requests: LibraryRequest[] = [];
    const partA = 'part_01alice_aaaa1111';
    const partB = 'part_02alice_bbbb2222';

    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        sendMessage: vi.fn(async (msg: unknown): Promise<LibraryReply> => {
          const req = msg as LibraryRequest;
          requests.push(req);
          if (req.action === 'list') {
            return {
              ok: true,
              message: 'ok',
              partitions: [
                { partitionId: partA, displayHandle: 'alice', mode: 'EXT_IDB' },
                { partitionId: partB, displayHandle: 'alice', mode: 'EXT_IDB' },
              ],
            };
          }
          if (req.action === 'previewMigrate') {
            return {
              ok: true,
              message: 'preview',
              migrationPreview: {
                partitionId: req.partitionId!,
                displayHandle: 'alice',
                bookmarkCount: 12,
                timelineCount: 45,
                footprintState: 'active',
                validFootprintCount: 7,
                archivedMediaCount: 3,
                inFlight: false,
              },
            };
          }
          if (req.action === 'migrate') {
            return {
              ok: Boolean(req.confirmMigration),
              pendingMedia: 3,
              message: '已迁移至桌面共享库，待迁移媒体 3 项',
            };
          }
          return { ok: false, message: 'unexpected' };
        }),
      },
    };

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<Library viewer="alice" sourceTabId={5} mode="pairing" />);
    });
    await flush();

    const select = container.querySelector<HTMLSelectElement>('select[aria-label="资料库选择"]')!;
    expect(select.textContent).toContain('尾号 aaaa1111');
    expect(select.textContent).toContain('尾号 bbbb2222');

    await act(async () => {
      select.value = partA;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();

    // Click "切换到桌面共享" -> fetches previewMigrate ONLY, does NOT call migrate yet!
    const startBtn = [...container.querySelectorAll('button')].find(b => b.textContent === '切换到桌面共享')!;
    await act(async () => {
      startBtn.click();
    });
    await flush();

    expect(requests.filter(r => r.action === 'migrate')).toHaveLength(0);
    const dialog = container.querySelector('[aria-label="首次切换到桌面共享确认"]')!;
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain('aaaa1111');
    expect(dialog.textContent).toContain('12');
    expect(dialog.textContent).toContain('45');
    expect(dialog.textContent).toContain('7');
    expect(dialog.textContent).toContain('7 天自动到期');
    expect(dialog.textContent).toContain('清除旧扩展足迹副本');
    expect(dialog.textContent).toContain('只读备份');
    expect(dialog.textContent).toContain('图片校验完成前请保留原始副本');
    expect(startBtn.getAttribute('aria-expanded')).toBe('true');
    expect(dialog.textContent).toContain('成功切换到桌面共享后将清除本机使用历史，回迁后默认暂停统计');
    expect(dialog.textContent).toContain('暂停新增网页共享收藏与足迹');

    // Cancel -> closes disclosure with 0 migrate calls
    const cancelBtn = [...dialog.querySelectorAll('button')].find(b => b.textContent === '取消')!;
    await act(async () => {
      cancelBtn.click();
    });
    await flush();
    expect(container.querySelector('[aria-label="首次切换到桌面共享确认"]')).toBeNull();
    expect(requests.filter(r => r.action === 'migrate')).toHaveLength(0);

    // Open again, then switch partition in dropdown -> disclosure dismissed without migrating
    await act(async () => {
      startBtn.click();
    });
    await flush();
    expect(container.querySelector('[aria-label="首次切换到桌面共享确认"]')).toBeTruthy();
    await act(async () => {
      select.value = partB;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    expect(container.querySelector('[aria-label="首次切换到桌面共享确认"]')).toBeNull();

    // Preview on partB and confirm -> sends migrate with confirmMigration: true
    const startBtnB = [...container.querySelectorAll('button')].find(b => b.textContent === '切换到桌面共享')!;
    await act(async () => {
      startBtnB.click();
    });
    await flush();
    const confirmBtn = [...container.querySelectorAll('button')].find(b => b.textContent === '确认切换到桌面共享')!;
    await act(async () => {
      confirmBtn.click();
    });
    await flush();

    const migrates = requests.filter(r => r.action === 'migrate');
    expect(migrates).toHaveLength(1);
    expect(migrates[0]).toMatchObject({
      action: 'migrate',
      partitionId: partB,
      confirmMigration: true,
    });
    const actionButton = (label: string) => [...container.querySelectorAll('button')].find(b => b.textContent === label);
    expect(actionButton('连接桌面')?.disabled).toBe(true);
    expect(actionButton('导回浏览器本地存储')?.disabled).toBe(true);
    expect(actionButton('同步离线图片')?.disabled).toBe(false);

    await act(async () => root.unmount());
  });
});

describe('Library visible shared workbench auto-refresh, partition isolation, visibility pause/resume & stale race guard (AC-DT01-04)', () => {
  interface MockConnectedWatchPort {
    clientMessages: unknown[];
    disconnected: boolean;
    emitServerEvent: (ev: unknown) => void;
  }

  function installWatchableChromeMock(
    handleLibrary: (req: LibraryRequest) => Promise<LibraryReply>,
  ) {
    const ports: MockConnectedWatchPort[] = [];
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        sendMessage: vi.fn((msg: unknown) => handleLibrary(msg as LibraryRequest)),
        connect: vi.fn(() => {
          const msgListeners: ((msg: unknown) => void)[] = [];
          const discListeners: (() => void)[] = [];
          const entry: MockConnectedWatchPort = {
            clientMessages: [],
            disconnected: false,
            emitServerEvent(ev: unknown) {
              if (entry.disconnected) return;
              for (const fn of msgListeners) fn(ev);
            },
          };
          ports.push(entry);
          return {
            postMessage(msg: unknown) {
              entry.clientMessages.push(msg);
            },
            disconnect() {
              entry.disconnected = true;
              for (const fn of discListeners) fn();
            },
            onMessage: { addListener: (fn: (msg: unknown) => void) => msgListeners.push(fn) },
            onDisconnect: { addListener: (fn: () => void) => discListeners.push(fn) },
          };
        }),
      },
    };
    return ports;
  }

  it('auto-refreshes an already-open empty search on same-partition invalidation without touching sibling or unpaired EXT_IDB partitions, stops on hide, and catches up on visible', async () => {
    const partSharedA = 'part_01alice_shared_aaaa';
    const partSharedB = 'part_02alice_shared_bbbb';
    const partLocalC = 'part_03alice_local_cccc';

    const searches: { partitionId?: string; query?: string }[] = [];
    const savedInA: { postId: string; text: string; authorHandle: string; publishedDate: string }[] = [];
    let revA = 1;

    const ports = installWatchableChromeMock(async req => {
      if (req.action === 'list') {
        return {
          ok: true,
          message: 'ok',
          partitions: [
            { partitionId: partSharedA, displayHandle: 'alice', mode: 'SHARED_SQLITE' },
            { partitionId: partSharedB, displayHandle: 'alice', mode: 'SHARED_SQLITE' },
            { partitionId: partLocalC, displayHandle: 'alice', mode: 'EXT_IDB' },
          ],
        };
      }
      if (req.action === 'search') {
        searches.push({ partitionId: req.partitionId, query: req.query });
        const q = (req.query ?? '').trim();
        const source = req.partitionId === partSharedA ? savedInA : [];
        const matched = source.filter(item => !q || item.text.includes(q) || item.postId.includes(q));
        return {
          ok: true,
          ...(req.partitionId !== partLocalC ? { partitionRevision: revA } : {}),
          message: matched.length ? '当前账号的收藏结果' : '未找到匹配的收藏',
          items: matched.map(m => ({
            postId: m.postId,
            text: m.text,
            read: false,
            bookmarkStatus: 'unread' as const,
            authorHandle: m.authorHandle,
            publishedDate: m.publishedDate,
            postUrl: `https://x.com/${m.authorHandle}/status/${m.postId}`,
          })),
        };
      }
      return { ok: false, message: 'unexpected' };
    });

    const hostA = document.createElement('div');
    const hostB = document.createElement('div');
    const hostC = document.createElement('div');
    document.body.append(hostA, hostB, hostC);
    const rootA = createRoot(hostA);
    const rootB = createRoot(hostB);
    const rootC = createRoot(hostC);

    await act(async () => {
      rootA.render(<Library viewer="alice" sourceTabId={10} mode="bookmarks" />);
      rootB.render(<Library viewer="alice" sourceTabId={10} mode="bookmarks" />);
      rootC.render(<Library viewer="alice" sourceTabId={10} mode="bookmarks" />);
    });
    await flush();

    // 1. Before any search is submitted, ZERO watch ports are opened
    expect(ports).toHaveLength(0);

    // 2. Searching on unpaired / EXT_IDB partition C MUST NOT open any watch port ("不激活未配对实例")
    const selectC = hostC.querySelector<HTMLSelectElement>('select[aria-label="资料库选择"]')!;
    await act(async () => {
      selectC.value = partLocalC;
      selectC.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    await act(async () => {
      hostC.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(ports).toHaveLength(0);

    // 3. Open empty search '77002' on shared partition A, and empty search 'other' on sibling shared partition B
    const selectA = hostA.querySelector<HTMLSelectElement>('select[aria-label="资料库选择"]')!;
    await act(async () => {
      selectA.value = partSharedA;
      selectA.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    const inputA = hostA.querySelector<HTMLInputElement>('input[aria-label="搜索本地收藏"]')!;
    const setReactInputValue = (el: HTMLInputElement, val: string) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      setter?.call(el, val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    await act(async () => {
      setReactInputValue(inputA, '77002');
    });
    await act(async () => {
      hostA.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(hostA.textContent).toContain('未找到匹配的收藏');
    expect(ports).toHaveLength(1);
    const portA = ports[0]!;
    expect(portA.clientMessages[0]).toMatchObject({ type: 'watch', viewer: 'alice', partitionId: partSharedA });

    const selectB = hostB.querySelector<HTMLSelectElement>('select[aria-label="资料库选择"]')!;
    await act(async () => {
      selectB.value = partSharedB;
      selectB.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    await act(async () => {
      hostB.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(ports).toHaveLength(2);
    const searchesBeforeInvalidation = searches.length;

    // 4. Desktop Reference Card saves post 77002 to partSharedA -> Core pushes invalidation ONLY for partSharedA
    savedInA.push({
      postId: '77002',
      text: '网页盾牌直发桌面并主动保存收藏闭环 77002',
      authorHandle: 'linmo_dev',
      publishedDate: '2026-12-26',
    });
    revA = 2;
    await act(async () => {
      portA.emitServerEvent({ type: 'library.partitionInvalidated', partitionId: partSharedA, revision: 2 });
    });
    await flush();

    // Host A automatically shows 77002 without clicking Search; sibling Host B & local Host C made ZERO searches!
    expect(hostA.textContent).toContain('网页盾牌直发桌面并主动保存收藏闭环 77002');
    expect(hostA.textContent).not.toContain('未找到匹配的收藏');
    const newSearches = searches.slice(searchesBeforeInvalidation);
    expect(newSearches).toEqual([{ partitionId: partSharedA, query: '77002' }]);

    // 5. Hide document -> active watch ports disconnect immediately ("隐藏停")
    const origVisDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    try {
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await flush();
      expect(portA.disconnected).toBe(true);
      expect(portA.clientMessages.at(-1)).toEqual({ type: 'unwatch' });

      // Mutation happens while workbench is hidden -> zero background searches while hidden!
      const countWhileHidden = searches.length;
      savedInA.push({
        postId: '770029',
        text: '隐藏期间新增收藏 77002',
        authorHandle: 'linmo_dev',
        publishedDate: '2026-12-26',
      });
      revA = 3;
      await flush();
      expect(searches.length).toBe(countWhileHidden);

      // Restore document visibility -> reconnects watch and runs catch-up search ("恢复可见补查")!
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await flush();
      expect(hostA.textContent).toContain('隐藏期间新增收藏 77002');
    } finally {
      if (origVisDesc) {
        Object.defineProperty(document, 'visibilityState', origVisDesc);
      }
    }

    await act(async () => {
      rootA.unmount();
      rootB.unmount();
      rootC.unmount();
    });
  });

  it('confirms shared deletion for one generation, keeps an unknown result visible and requires explicit restore', async () => {
    const partitionId = 'part_shared_alice';
    const requests: LibraryRequest[] = [];
    const item = digestItem('101');
    let resolveDelete!: (reply: LibraryReply) => void;
    let resolveRefresh!: (reply: LibraryReply) => void;
    let searches = 0;
    const ports = installWatchableChromeMock(async req => {
      requests.push(req);
      if (req.action === 'list') return { ok: true, message: 'ok', partitions: [
        { partitionId, displayHandle: 'alice', verified: true, mode: 'SHARED_SQLITE' },
      ] };
      if (req.action === 'search') {
        searches++;
        if (searches === 3) return new Promise(resolve => { resolveRefresh = resolve; });
        return { ok: true, message: 'ok', authorityEpoch: 2,
          items: [{ ...item, saveId: searches === 1 ? 'old' : 'latest' }] };
      }
      if (req.action === 'deleteBookmark') return new Promise(resolve => { resolveDelete = resolve; });
      if (req.action === 'save') return { ok: false, message: '此帖已删除',
        restoreTarget: { postId: item.postId, authorityEpoch: 2, deletedSaveId: 'latest' } };
      if (req.action === 'restoreBookmark') return { ok: true, message: '已重新保存到本机' };
      throw Error('Unexpected action');
    });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent === label)!;
    const invalidate = (revision: number) => act(async () => {
      ports[0]!.emitServerEvent({ type: 'library.partitionInvalidated', partitionId, revision });
    });
    await act(async () => root.render(<Library viewer="alice" sourceTabId={11} />));
    await act(async () => {
      host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await act(async () => button('删除收藏').click());
    expect(host.textContent).toContain('浏览器和桌面端都会移除此收藏，X 上的书签不受影响');
    await invalidate(2);
    expect(button('确认删除')).toBeUndefined();
    await invalidate(3);
    await act(async () => button('删除收藏').click());
    await act(async () => button('确认删除').click());
    expect(requests.at(-1)).toMatchObject({ action: 'deleteBookmark', partitionId, authorityEpoch: 2,
      expectedStatus: 'unread', postId: item.postId, saveId: 'latest' });
    await invalidate(4);
    await act(async () => resolveDelete({ ok: false, message: '收藏状态待核对' }));
    await act(async () => resolveRefresh({ ok: true, message: 'old', items: [item] }));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(searches).toBe(3);
    expect(host.textContent).toContain('收藏状态待核对');
    expect(host.textContent).not.toContain(item.text);
    await act(async () => button('保存当前原帖').click());
    expect(host.textContent).toContain('浏览器和桌面端都能看到此收藏');
    expect(requests.at(-1)?.action).toBe('save');
    await act(async () => button('重新保存到本机').click());
    expect(requests.at(-1)).toMatchObject({ action: 'restoreBookmark', partitionId, authorityEpoch: 2,
      postId: item.postId, deletedSaveId: 'latest' });
    await act(async () => root.unmount());
  });

  it('does not resurrect an unread digest after a mark-read or keep private results on a rejected refresh', async () => {
    const partitionId = 'part_alice_shared';
    const item = digestItem('101');
    const before: LibraryReply = { ok: true, message: 'ok', authorityEpoch: 2,
      items: [item], dailyDigest: [item], partitionRevision: 1 };
    let searches = 0;
    let resolveStale!: (reply: LibraryReply) => void;
    const ports = installWatchableChromeMock(async req => {
      if (req.action === 'list') return { ok: true, message: 'ok', partitions: [
        { partitionId, displayHandle: 'alice', verified: true, mode: 'SHARED_SQLITE' },
      ] };
      if (req.action === 'markRead') return { ok: true, message: 'ok' };
      if (req.action !== 'search') throw Error('Unexpected action');
      searches++;
      if (searches === 1) return before;
      if (searches === 2) return new Promise(resolve => { resolveStale = resolve; });
      if (searches === 3) return { ...before, partitionRevision: 3,
        items: [{ ...item, bookmarkStatus: 'read', read: true }], dailyDigest: [] };
      if (searches === 4) return { ok: false, message: '桌面服务暂时不可用', code: 'CORE_UNAVAILABLE' };
      return { ok: false, message: '无法核实当前账号', code: 'STALE_CONTEXT' };
    });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<Library viewer="alice" sourceTabId={11} />));
    await act(async () => {
      host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(host.querySelector(digestSelector)).toBeTruthy();
    const invalidate = (revision: number) => act(async () => {
      ports[0]!.emitServerEvent({ type: 'library.partitionInvalidated', partitionId, revision });
    });
    await invalidate(2);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="xh-library-mark-read"]')!.click());
    expect(host.querySelector(digestSelector)).toBeNull();
    await act(async () => resolveStale(before));
    expect(host.querySelector(digestSelector)).toBeNull();
    expect(host.textContent).toContain('已读收藏');
    await invalidate(4);
    expect(host.textContent).toContain('上次搜索结果');
    expect(host.textContent).toContain('已读收藏');
    await invalidate(5);
    expect(host.textContent).not.toContain(item.text);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('无法核实当前账号');
    await act(async () => root.unmount());
  });

  it('prevents stale in-flight auto-refresh from overwriting a newer manual search or switched viewer account', async () => {
    const partSharedA = 'part_01alice_race_aaaa';
    let resolveDelayedOldRefresh: ((reply: LibraryReply) => void) | null = null;
    let interceptNextOldQuery = false;

    const ports = installWatchableChromeMock(async req => {
      if (req.action === 'list') {
        return {
          ok: true,
          message: 'ok',
          partitions:
            req.viewer === 'alice'
              ? [{ partitionId: partSharedA, displayHandle: 'alice', mode: 'SHARED_SQLITE' }]
              : [],
        };
      }
      if (req.action === 'search') {
        if (req.query === 'old_kw' && interceptNextOldQuery) {
          interceptNextOldQuery = false;
          return new Promise<LibraryReply>(resolve => {
            resolveDelayedOldRefresh = resolve;
          });
        }
        if (req.query === 'new_kw') {
          return {
            ok: true,
            partitionRevision: 5,
            message: '当前账号的收藏结果',
            items: [
              {
                postId: '9002',
                text: '新检索命中结果 new_kw',
                read: false,
                bookmarkStatus: 'unread',
                authorHandle: 'alice',
                publishedDate: '2026-12-26',
              },
            ],
          };
        }
        return { ok: true, partitionRevision: 1, message: '未找到匹配的收藏', items: [] };
      }
      return { ok: false, message: 'unexpected' };
    });

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<Library viewer="alice" sourceTabId={11} mode="bookmarks" />);
    });
    await flush();

    // Auto-selected single partition `partSharedA`; submit initial search `old_kw`
    const input = host.querySelector<HTMLInputElement>('input[aria-label="搜索本地收藏"]')!;
    const setVal = (val: string) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, val);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    await act(async () => setVal('old_kw'));
    await act(async () => {
      host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(ports).toHaveLength(1);

    // Trigger invalidation -> starts slow auto-refresh for `old_kw`
    interceptNextOldQuery = true;
    await act(async () => {
      ports[0]!.emitServerEvent({ type: 'library.partitionInvalidated', partitionId: partSharedA, revision: 2 });
    });
    await flush();
    expect(resolveDelayedOldRefresh).toBeTypeOf('function');

    // Before `old_kw` auto-refresh finishes, user submits a newer search `new_kw`
    await act(async () => setVal('new_kw'));
    await act(async () => {
      host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(host.textContent).toContain('新检索命中结果 new_kw');

    // Now the stale `old_kw` refresh resolves late -> MUST NOT overwrite `new_kw`!
    await act(async () => {
      resolveDelayedOldRefresh?.({
        ok: true,
        partitionRevision: 2,
        message: '当前账号的收藏结果',
        items: [
          {
            postId: '9001',
            text: '过期的旧检索结果 old_kw',
            read: false,
            bookmarkStatus: 'unread',
            authorHandle: 'alice',
            publishedDate: '2026-12-26',
          },
        ],
      });
    });
    await flush();
    expect(host.textContent).toContain('新检索命中结果 new_kw');
    expect(host.textContent).not.toContain('过期的旧检索结果 old_kw');

    // Switching viewer account clears state and disconnects active watch
    const latestPort = ports.at(-1)!;
    await act(async () => {
      root.render(<Library viewer="bob" sourceTabId={11} mode="bookmarks" />);
    });
    await flush();
    expect(latestPort.disconnected).toBe(true);
    expect(host.textContent).not.toContain('新检索命中结果 new_kw');

    await act(async () => root.unmount());
  });
});

it('shows only verified post destinations, plain text and selectable HTTPS links in the library', async () => {
  const item = {
    ...digestItem('100'), hasImageSnapshot: true, authorName: '@Mori', postUrl: 'https://x.com/mori/status/100',
    text: '<img src=x>\n第二段', isExcerpt: true,
    externalLinks: [
      { url: 'https://example.org/post', label: 'example' },
      { url: 'https://example.org/post', label: 'duplicate' },
      { url: 'https://alice@example.org/private', label: 'credentials' },
      { url: 'https://t.co/short', label: 'short' },
      { url: 'javascript:alert(1)', label: 'invalid' },
    ],
  };
  const sendMessage = async (request: LibraryRequest): Promise<LibraryReply> =>
    request.action === 'list'
      ? { ok: true, message: '', partitions: [{ partitionId: 'part_alice_local', displayHandle: 'alice', mode: 'EXT_IDB' }] }
      : { ok: true, message: '', items: [item, { ...item, hasImageSnapshot: false, postId: '101', postUrl: 'https://example.org/other' }] };
  vi.stubGlobal('chrome', { runtime: { sendMessage } });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<Library viewer="alice" sourceTabId={7} />));
  await act(async () => {
    host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  const detail = host.querySelector('[aria-label="收藏详情"]')!;
  expect(detail.querySelector('article header')?.textContent?.match(/@mori/gi)).toHaveLength(1);
  expect(detail.querySelector('p')?.textContent).toBe(item.text);
  expect(detail.querySelector('img')).toBeNull();
  expect(detail.textContent).toContain('[节选]');
  expect(detail.textContent).toContain('含图片快照');
  expect([...detail.querySelectorAll('a')].map(el => el.href)).toEqual([item.postUrl]);
  expect([...detail.querySelectorAll('[aria-label="相关外链"] span')].map(el => el.textContent))
    .toEqual(['https://example.org/post']);
  await act(async () => host.querySelectorAll<HTMLButtonElement>('.xh-ext-flat-item')[1]!.click());
  expect(detail.querySelector('a')).toBeNull();
  expect(detail.textContent).not.toContain('含图片快照');
  await act(async () => root.unmount());
});
