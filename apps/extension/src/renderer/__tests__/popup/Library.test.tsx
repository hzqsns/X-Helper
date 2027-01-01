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
    expect(host.querySelector('[aria-selected=true] .xh-status-dot')).toBeNull();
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

describe('Library first-migration disclosure & confirmation dialog (P1-05)', () => {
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
