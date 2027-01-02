// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import type { Settings } from '@xh/domain';
import { ExtensionWorkbench } from '../../popup/ExtensionWorkbench';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface TabEntry {
  id: number;
  url: string;
  viewer: string | null;
}

function setupWorkbenchEnv(options: {
  search: string;
  tabs: TabEntry[];
  storageByViewer: Record<string, Settings>;
  muteSettings?: Settings;
}) {
  window.history.replaceState({}, '', `/workbench.html${options.search}`);
  const saveCalls: unknown[] = [];

  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: {
      getURL: (page: string) => `chrome-extension://testext/${page}`,
      sendMessage: vi.fn(async (msg: unknown) => {
        const req = msg as { type?: string };
        if (req.type === 'filter.read') return options.muteSettings;
        if (req.type === 'filter.save') {
          saveCalls.push(msg);
          return { ok: true, settings: { enabled: true, blocked: ['mori'], allowed: [] } };
        }
        if (req.type === 'library') {
          return { ok: true, message: 'ok', partitions: [] };
        }
        return { ok: false };
      }),
    },
    storage: {
      local: {
        get: vi.fn(async (key: string) => {
          const viewer = key.replace(/^filter\.v1\./, '');
          const data = options.storageByViewer[viewer];
          return data ? { [key]: data } : {};
        }),
      },
    },
    tabs: {
      query: vi.fn(async (q: { active?: boolean }) => {
        if (q.active) {
          return [{ id: 999, url: `chrome-extension://testext/workbench.html${options.search}` }];
        }
        return options.tabs.map(t => ({ id: t.id, url: t.url }));
      }),
      sendMessage: vi.fn(async (tabId: number, msg: { type?: string }) => {
        const found = options.tabs.find(t => t.id === tabId);
        if (!found) throw new Error('No tab with id');
        if (msg.type === 'filter.viewer') return found.viewer;
        if (msg.type === 'filter.visibility') return { showing: false, count: 0 };
        if (msg.type === 'diagnostics.control') return null;
        return null;
      }),
    },
  };

  return { saveCalls };
}

async function flush() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function mountList() {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<ExtensionWorkbench />));
  await flush();
  async function click(label: string) {
    const button = [...container.querySelectorAll('button')].find(
      item => (item.getAttribute('aria-label') ?? item.textContent) === label,
    );
    expect(button, label).toBeTruthy();
    await act(async () => button!.click());
    await flush();
  }
  async function type(selector: string, text: string) {
    const input = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
    const prototype = input instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  return { root, container, click, type };
}

afterEach(() => {
  document.body.replaceChildren();
  window.history.replaceState({}, '', '/');
  vi.restoreAllMocks();
});

describe('ExtensionWorkbench live source X tab verification (P1-03)', () => {
  it('never loads or displays URL viewer personal blocklist when source X tab is closed or mismatched', async () => {
    setupWorkbenchEnv({
      search: '?tabId=42&viewer=alice&section=rules',
      tabs: [], // Tab 42 is already closed!
      storageByViewer: {
        alice: { enabled: true, blocked: ['mori'], allowed: ['trusted_friend'] },
      },
    });

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<ExtensionWorkbench />);
    });
    await flush();

    expect(container.querySelector('input[type="search"]')).toBeNull();
    expect(container.textContent).not.toContain('@mori');
    expect(container.textContent).not.toContain('trusted_friend');
    expect(container.textContent).toContain('未连接 X 页');
    expect(container.textContent).toContain('请保持一个已登录的 X 标签页');

    await act(async () => root.unmount());
  });

  it('rejects ambiguous multi-tab windows when opened without explicit tabId', async () => {
    setupWorkbenchEnv({
      search: '?section=rules',
      tabs: [
        { id: 1, url: 'https://x.com/home', viewer: 'alice' },
        { id: 2, url: 'https://x.com/home', viewer: 'bob' },
      ],
      storageByViewer: {
        alice: { enabled: true, blocked: ['mori'], allowed: [] },
        bob: { enabled: true, blocked: ['example'], allowed: [] },
      },
    });

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<ExtensionWorkbench />);
    });
    await flush();

    expect(container.querySelector('input[type="search"]')).toBeNull();
    expect(container.textContent).not.toContain('@mori');
    expect(container.textContent).not.toContain('@example');

    await act(async () => root.unmount());
  });

  it('wipes personal lists and disables submission immediately when source tab closes or switches account on focus', async () => {
    const tabs: TabEntry[] = [{ id: 42, url: 'https://x.com/home', viewer: 'alice' }];
    const { saveCalls } = setupWorkbenchEnv({
      search: '?tabId=42&viewer=alice&section=rules',
      tabs,
      storageByViewer: {
        alice: { enabled: true, blocked: ['mori'], allowed: [] },
        bob: { enabled: true, blocked: ['other'], allowed: [] },
      },
    });

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<ExtensionWorkbench />);
    });
    await flush();

    expect(container.querySelector('input[type="search"]')).toBeTruthy();
    expect(container.querySelector('ul')?.textContent).toContain('@mori');

    // Now tab 42 switches account from @alice to @bob and user focuses back on the workbench
    tabs[0]!.viewer = 'bob';
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flush();

    expect(container.querySelector('input[type="search"]')).toBeNull();
    expect(container.textContent).not.toContain('@mori');
    expect(container.textContent).not.toContain('@other');
    expect(container.textContent).toContain('来源 X 标签页已关闭或登录账号已变化');
    expect(saveCalls).toHaveLength(0);

    await act(async () => root.unmount());
  });

  it('filters locally, previews list changes and saves both drafts after switching lists', async () => {
    const { saveCalls } = setupWorkbenchEnv({
      search: '?tabId=42&viewer=alice&section=rules',
      tabs: [{ id: 42, url: 'https://x.com/home', viewer: 'alice' }],
      storageByViewer: { alice: { enabled: true, blocked: ['mori', 'bob'], allowed: ['mori'] } },
    });
    const { container, root, click, type } = await mountList();
    expect(container.textContent).toContain('白名单优先');
    expect(container.querySelector('main img')).toBeNull();
    await type('input[type=search]', '@Mo');
    expect(container.querySelector('ul')?.textContent).not.toContain('@bob');
    await click('从个人过滤移除 @mori');
    expect(container.textContent).toContain('没有匹配的账号');
    await click('批量编辑');
    expect(container.querySelector('textarea')?.value).toBe('@bob');
    await type('textarea', '@bob\n*');
    await click('应用更改');
    expect(container.querySelector('[role=alert]')?.textContent).toContain('第 2 行');
    await type('textarea', '@BOB\n@mori\n@bob');
    expect(container.textContent).toContain('新增 1 个 · 移除 0 个');
    await click('白名单');
    expect(container.textContent).toContain('请先完成「个人过滤」的编辑');
    await click('导入文本');
    await type('textarea', '# comment\n@_cat\n@Mori');
    await click('应用更改');
    await click('个人过滤');
    expect(container.querySelector('textarea')?.value).toBe('@BOB\n@mori\n@bob');
    await click('应用更改');
    await click('添加账号');
    await type('input[aria-label="添加用户名"]', 'EXAMPLE');
    await click('添加');
    expect(saveCalls).toHaveLength(0);
    expect(container.querySelector('ul')?.textContent).toContain('@example');
    await click('保存设置');
    expect(saveCalls).toEqual([expect.objectContaining({
      viewer: 'alice', sourceTabId: 42, enabled: true, blocked: '@bob\n@mori\n@example',
      allowed: '@mori\n@_cat',
    })]);
    expect(container.textContent).toContain('已保存 · 首页过滤已开启');
    await act(async () => root.unmount());
  });

  it('keeps the draft revision on focus and prevents overwriting a newer list', async () => {
    const stored = { enabled: true, blocked: ['mori'], allowed: [], revision: 'before' };
    const { saveCalls } = setupWorkbenchEnv({
      search: '?tabId=42&viewer=alice&section=rules',
      tabs: [{ id: 42, url: 'https://x.com/home', viewer: 'alice' }],
      storageByViewer: { alice: stored },
    });
    const { container, root, click } = await mountList();
    await click('从个人过滤移除 @mori');
    stored.revision = 'after';
    stored.blocked = ['other'];
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await flush();
    expect(container.textContent).toContain('名单已在其他地方更新');
    await click('保存设置');
    expect(saveCalls).toHaveLength(0);
    await click('放弃草稿');
    expect(container.querySelector('ul')?.textContent).toContain('@other');
    await act(async () => root.unmount());
  });

  it('keeps a verified library available if only the filter settings fail to load', async () => {
    setupWorkbenchEnv({
      search: '?tabId=42&viewer=alice&section=rules',
      tabs: [{ id: 42, url: 'https://x.com/home', viewer: 'alice' }],
      storageByViewer: {},
    });
    vi.mocked(chrome.storage.local.get).mockRejectedValueOnce(new Error('local read failed'));
    const { root, container, click } = await mountList();
    expect(container.textContent).toContain('无法读取过滤名单');
    expect(container.textContent).toContain('@alice');
    expect(container.querySelector('[role=switch]')).toBeNull();
    await click('重试');
    expect(container.querySelector('[role=switch]')).not.toBeNull();
    await click('我的收藏');
    expect(container.querySelector('[aria-label="资料库选择"]')).not.toBeNull();
    await act(async () => root.unmount());
  });

  it('retains a manual edit made while an import file is being read', async () => {
    setupWorkbenchEnv({
      search: '?tabId=42&viewer=alice&section=rules',
      tabs: [{ id: 42, url: 'https://x.com/home', viewer: 'alice' }], storageByViewer: {},
    });
    const { root, container, click, type } = await mountList();
    await click('导入文本');
    const input = container.querySelector<HTMLInputElement>('input[type=file]')!;
    let done!: (value: string) => void;
    const file = new File(['@slow'], 'names.txt');
    vi.spyOn(file, 'text').mockReturnValue(new Promise(resolve => { done = resolve; }));
    Object.defineProperty(input, 'files', { value: [file] });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    await type('textarea', '@manual');
    await act(async () => done('@slow'));
    expect(container.querySelector('textarea')?.value).toBe('@manual');
    await act(async () => root.unmount());
  });

  it('accepts a pending same-account save after workbench focus returns', async () => {
    setupWorkbenchEnv({
      search: '?tabId=42&viewer=alice&section=rules',
      tabs: [{ id: 42, url: 'https://x.com/home', viewer: 'alice' }], storageByViewer: {},
    });
    const { root, container, click, type } = await mountList();
    await click('添加账号');
    await type('[aria-label="添加用户名"]', '@mori');
    await click('添加');
    let done!: (value: unknown) => void;
    vi.mocked(chrome.runtime.sendMessage).mockImplementationOnce(() => new Promise(resolve => { done = resolve; }));
    await click('保存设置');
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await act(async () => done({ ok: true, settings: { enabled: false, blocked: ['mori'], allowed: [], revision: 'after' } }));
    await flush();
    expect(container.textContent).toContain('已保存 · 首页过滤已关闭');
    expect(container.textContent).not.toContain('放弃草稿');
    await act(async () => root.unmount());
  });

  it('retains a verified draft when the save receipt is lost and clears it on account change', async () => {
    const tab = { id: 42, url: 'https://x.com/home', viewer: 'alice' };
    setupWorkbenchEnv({
      search: '?tabId=42&viewer=alice&section=rules', tabs: [tab],
      storageByViewer: { alice: { enabled: true, blocked: [], allowed: [] } },
    });
    const { root, container, click, type } = await mountList();
    await click('添加账号');
    await type('[aria-label="添加用户名"]', '@mori');
    await click('添加');
    vi.mocked(chrome.runtime.sendMessage).mockRejectedValueOnce(new Error('Message port closed'));
    await click('保存设置');
    expect(container.textContent).toContain('保存状态待核对');
    expect(container.querySelector('ul')?.textContent).toContain('@mori');
    tab.viewer = 'bob';
    await click('保存设置');
    expect(container.textContent).not.toContain('@mori');
    expect(container.textContent).toContain('登录账号已变化');
    await act(async () => root.unmount());
  });

  it('returns keyboard focus on Escape and keeps ordinary edits separate from immediate mute removal', async () => {
    const stored = {
      enabled: true, blocked: ['mori'], allowed: [], revision: 'before',
      mutePartitionId: 'part_12345678-1234-1234-1234-123456789abc',
    };
    const { saveCalls } = setupWorkbenchEnv({
      search: '?tabId=42&viewer=alice&section=rules',
      tabs: [{ id: 42, url: 'https://x.com/home', viewer: 'alice' }],
      storageByViewer: { alice: stored },
      muteSettings: { ...stored, forYouMuted: ['bob'] },
    });
    const { container, root, click, type } = await mountList();
    await click('批量编辑');
    await act(async () => {
      container.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.activeElement?.textContent).toBe('批量编辑');
    await click('添加账号');
    await type('input[aria-label="添加用户名"]', 'EXAMPLE');
    await act(async () => {
      container.querySelector('input[aria-label="添加用户名"]')!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await click('移除 @bob');
    expect(saveCalls).toEqual([expect.objectContaining({ blocked: '@mori', removeMute: 'bob', expectedRevision: 'before' })]);
    expect(container.querySelector('ul')?.textContent).toContain('@example');
    expect(container.textContent).toContain('更改尚未保存');
    await click('保存设置');
    expect(saveCalls[1]).toMatchObject({ blocked: '@mori\n@example', expectedRevision: '' });
    await act(async () => root.unmount());
  });

  it('opens Usage Insights from ?section=insights and sidebar nav, supports theme switching, and wipes insights view immediately on tab loss', async () => {
    const tabs: TabEntry[] = [{ id: 42, url: 'https://x.com/home', viewer: 'alice' }];
    window.history.replaceState({}, '', '/workbench.html?tabId=42&viewer=alice&section=insights');

    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        getURL: (page: string) => `chrome-extension://testext/${page}`,
        sendMessage: vi.fn(async (msg: unknown) => {
          const req = msg as { type?: string; querySeq?: number };
          if (req.type === 'insights.listPartitions') {
            return {
              ok: true,
              partitions: [
                {
                  partitionId: 'part_01alice_aaaa1111',
                  mode: 'EXT_IDB',
                  authorityEpoch: 1,
                },
              ],
            };
          }
          if (req.type === 'insights.readBookmarkRates') {
            return {
              ok: true,
              querySeq: req.querySeq ?? 1,
              authorityEpoch: 1,
              summary: {
                timeZone: 'Asia/Shanghai',
                startDate: '2026-11-29',
                endDate: '2026-12-28',
                totalActiveCount: 8,
                readCount: 3,
                archivedCount: 2,
                unreadCount: 3,
                processedCount: 5,
                readingCompletionRate: {
                  fractionText: '3/8',
                  percentageText: '37.5%',
                },
                processedRate: {
                  fractionText: '5/8',
                  percentageText: '62.5%',
                },
              },
            };
          }
          return { ok: true, partitions: [] };
        }),
      },
      storage: {
        local: {
          get: vi.fn(async () => ({
            'filter.v1.alice': { enabled: true, blocked: [], allowed: [] },
          })),
        },
      },
      tabs: {
        query: vi.fn(async (q: { active?: boolean }) => {
          if (q.active) {
            return [{ id: 999, url: 'chrome-extension://testext/workbench.html?tabId=42&viewer=alice&section=insights' }];
          }
          return tabs.map(t => ({ id: t.id, url: t.url }));
        }),
        sendMessage: vi.fn(async (tabId: number, msg: { type?: string }) => {
          const found = tabs.find(t => t.id === tabId);
          if (!found) throw new Error('No tab with id');
          if (msg.type === 'filter.viewer') return found.viewer;
          if (msg.type === 'filter.visibility') return { showing: false, count: 0 };
          return null;
        }),
      },
    };

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<ExtensionWorkbench />);
    });
    await flush();

    const navBtn = container.querySelector<HTMLButtonElement>('[data-testid="xh-wb-nav-insights"]')!;
    expect(navBtn.getAttribute('aria-current')).toBe('page');

    const select = container.querySelector<HTMLSelectElement>('[data-testid="xh-insights-partition-select"]')!;
    expect(select.value).toBe('');
    await act(async () => {
      select.value = 'part_01alice_aaaa1111';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    expect(container.textContent).toContain('37.5%');

    // Switch to settings -> toggle dark theme -> switch back to insights via sidebar button
    const settingsBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('设置与存储'))!;
    await act(async () => {
      settingsBtn.click();
    });
    await flush();
    const darkBtn = [...container.querySelectorAll('button')].find(b => b.textContent === '深色')!;
    await act(async () => {
      darkBtn.click();
    });
    expect(document.documentElement.getAttribute('data-xh-theme')).toBe('dark');

    await act(async () => {
      navBtn.click();
    });
    await flush();
    expect(container.querySelector('[data-testid="xh-insights-partition-select"]')).toBeTruthy();

    // Source X tab closes -> focus revalidation unmounts UsageInsights and wipes all partition options & figures
    tabs.length = 0;
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flush();

    expect(container.querySelector('[data-testid="xh-insights-partition-select"]')).toBeNull();
    expect(container.querySelector('[data-testid="xh-insights-card"]')).toBeNull();
    expect(container.textContent).not.toContain('37.5%');
    expect(container.querySelector('[data-testid="xh-insights-unconnected"]')).toBeTruthy();

    document.documentElement.removeAttribute('data-xh-theme');
    await act(async () => root.unmount());
  });

  it('mounts RecallWorkbench standalone without any open X tab, wipes selected recall view on live X account switch, and exposes EXT_IDB grantRecall in pairing settings (F05)', async () => {
    const tabs: TabEntry[] = []; // Zero X tabs open!
    const sentMessages: { type?: string; action?: string }[] = [];

    window.history.replaceState({}, '', '/workbench.html?section=recall');
    Reflect.set(globalThis, 'chrome', {
      runtime: {
        getURL: (page: string) => `chrome-extension://testext/${page}`,
        connect: vi.fn(() => ({
          onMessage: { addListener: vi.fn() },
          onDisconnect: { addListener: vi.fn() },
          disconnect: vi.fn(),
        })),
        sendMessage: vi.fn(async (raw: unknown) => {
          const req = raw as { type?: string; action?: string };
          sentMessages.push(req);
          if (req.type === 'recall.partitions') {
            return {
              ok: true,
              partitions: [
                {
                  partitionId: 'part_01mori',
                  authorityEpoch: 1,
                  displayHandle: 'mori',
                  stableAccountId: '88001',
                  mode: 'EXT_IDB',
                  canManage: true,
                  canImport: true,
                  canNotify: true,
                },
                {
                  partitionId: 'part_02alice',
                  authorityEpoch: 1,
                  displayHandle: 'alice',
                  stableAccountId: '88002',
                  mode: 'EXT_IDB',
                  canManage: true,
                  canImport: true,
                  canNotify: true,
                },
              ],
            };
          }
          if (req.type === 'recall.run') {
            const inner = (raw as { request?: { querySeq?: number } }).request;
            return {
              ok: true,
              partitionId: 'part_01mori',
              authorityEpoch: 1,
              querySeq: inner?.querySeq ?? 1,
              recallRev: 1,
              localDate: '2026-12-31',
              enabled: true,
              timelineEnabled: true,
              passiveEnabled: true,
              ownerAccountId: '88001',
              seen: false,
              dismissed: false,
              muted: false,
              hasHistory: true,
              yearCount: 1,
              totalCount: 1,
              years: [{ year: 2025, count: 1 }],
              items: [
                {
                  partitionId: 'part_01mori',
                  postId: '1001',
                  authorHandle: 'mori',
                  authorName: 'Mori',
                  authorAccountId: '88001',
                  publishedDate: '2025-12-31',
                  publishedMonth: '2025-12',
                  publishedAtMs: Date.UTC(2025, 11, 31, 9, 0, 0),
                  text: '独立无 X 标签页时查看的往年今日记录',
                  isExcerpt: false,
                  externalLinks: [],
                  source: 'official_archive',
                  updatedAtMs: 100,
                },
              ],
            };
          }
          if (req.type === 'library' && req.action === 'list') {
            return {
              ok: true,
              message: 'ok',
              partitions: [
                {
                  partitionId: 'part_01mori',
                  displayHandle: 'mori',
                  mode: 'EXT_IDB',
                  paired: true,
                },
              ],
            };
          }
          if (req.type === 'library' && req.action === 'grantRecall') {
            return { ok: true, message: '已在桌面确认「那年今日」回顾管理权限' };
          }
          return { ok: true };
        }),
      },
      storage: {
        local: {
          get: vi.fn(async () => ({})),
        },
      },
      tabs: {
        query: vi.fn(async (q: { active?: boolean }) => {
          if (q.active) {
            return [{ id: 999, url: 'chrome-extension://testext/workbench.html?section=recall' }];
          }
          return tabs.map(t => ({ id: t.id, url: t.url }));
        }),
        sendMessage: vi.fn(async (tabId: number, msg: { type?: string }) => {
          const found = tabs.find(t => t.id === tabId);
          if (!found) throw new Error('No tab');
          if (msg.type === 'filter.viewer') return found.viewer;
          if (msg.type === 'filter.visibility') return { showing: false, count: 0 };
          return null;
        }),
      },
    });

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<ExtensionWorkbench />);
    });
    await flush();

    // 1. Recall entry button (`data-testid="recall-open"`) is active and starts in blank partition selection with 0 post leak
    const openBtn = container.querySelector<HTMLButtonElement>('[data-testid="recall-open"]')!;
    expect(openBtn).toBeTruthy();
    expect(openBtn.getAttribute('aria-current')).toBe('page');
    expect(container.textContent).not.toContain('独立无 X 标签页时查看的往年今日记录');

    const partBtns = container.querySelectorAll<HTMLButtonElement>('[data-testid="recall-partition"]');
    expect(partBtns.length).toBe(2);

    // 2. Selecting `@mori` partition loads recall content even with 0 open X tabs!
    await act(async () => {
      partBtns[0]!.click();
    });
    await flush();
    expect(container.textContent).toContain('独立无 X 标签页时查看的往年今日记录');

    // 3. User opens X as `mori`, then switches live X tab account to `alice` -> recall view resets to blank partition selection!
    tabs.push({ id: 77, url: 'https://x.com/home', viewer: 'mori' });
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flush();
    expect(container.textContent).toContain('@mori');

    tabs[0] = { id: 77, url: 'https://x.com/home', viewer: 'alice' };
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flush();
    expect(container.textContent).not.toContain('独立无 X 标签页时查看的往年今日记录');
    expect(container.querySelectorAll('[data-testid="recall-partition"]').length).toBe(2);

    // 4. Switch X tab back to `mori` and open Settings & Storage -> verify base permission disclosure & EXT_IDB `grantRecall` button
    tabs[0] = { id: 77, url: 'https://x.com/home', viewer: 'mori' };
    const settingsBtn = [...container.querySelectorAll('button')].find(b =>
      b.textContent?.includes('设置与存储'),
    )!;
    await act(async () => {
      settingsBtn.click();
    });
    await flush();

    expect(container.textContent).toContain('同步模块开关设置');
    expect(container.textContent).toContain('不会自动提升旧配对权限');
    expect(container.textContent).not.toContain('记录浏览足迹');
    const grantBtn = container.querySelector<HTMLButtonElement>('[data-testid="xh-pairing-grant-recall"]')!;
    expect(grantBtn).toBeTruthy();
    await act(async () => {
      grantBtn.click();
    });
    await flush();
    expect(sentMessages.some(m => m.type === 'library' && m.action === 'grantRecall')).toBe(true);

    await act(async () => root.unmount());
  });

  it('shows exact permission prompts for 5-capability pairings, rejects legacy pairings lacking manage_settings without sub-scope button, and keeps notifications closed by default (F05 review)', async () => {
    const tabs: TabEntry[] = [{ id: 88, url: 'https://x.com/home', viewer: 'alice' }];
    let moriGranted = false;

    window.history.replaceState({}, '', '/workbench.html?tabId=88&viewer=alice&section=recall');
    Reflect.set(globalThis, 'chrome', {
      runtime: {
        getURL: (page: string) => `chrome-extension://testext/${page}`,
        connect: vi.fn(() => ({
          onMessage: { addListener: vi.fn() },
          onDisconnect: { addListener: vi.fn() },
          disconnect: vi.fn(),
        })),
        sendMessage: vi.fn(async (raw: unknown) => {
          const req = raw as {
            type?: string;
            action?: string;
            partitionId?: string;
            request?: { partitionId?: string; querySeq?: number };
          };
          if (req.type === 'recall.partitions') {
            return {
              ok: true,
              partitions: [
                {
                  // Legacy 4-capability SHARED_SQLITE pairing (missing `manage_settings`)
                  partitionId: 'part_legacy_alice',
                  authorityEpoch: 2,
                  displayHandle: 'alice',
                  stableAccountId: '88002',
                  mode: 'SHARED_SQLITE',
                  canManage: false,
                  canImport: true,
                  canNotify: false,
                  paired: true,
                  hasManageSettings: false,
                  recallManagementGranted: false,
                  canRequestRecallGrant: false,
                },
                {
                  // New 5-capability SHARED_SQLITE pairing (`manage_settings` present, sub-scope separate)
                  partitionId: 'part_fivecap_mori',
                  authorityEpoch: 2,
                  displayHandle: 'mori',
                  stableAccountId: '88001',
                  mode: 'SHARED_SQLITE',
                  canManage: moriGranted,
                  canImport: true,
                  canNotify: false,
                  paired: true,
                  hasManageSettings: true,
                  recallManagementGranted: moriGranted,
                  canRequestRecallGrant: !moriGranted,
                },
              ],
            };
          }
          if (req.type === 'recall.grant') {
            if (req.partitionId === 'part_fivecap_mori') {
              moriGranted = true;
              return { ok: true, granted: true };
            }
            return { ok: true, granted: false };
          }
          if (req.type === 'recall.run') {
            const pid = req.request?.partitionId ?? 'part_legacy_alice';
            const handle = pid === 'part_fivecap_mori' ? 'mori' : 'alice';
            return {
              ok: true,
              partitionId: pid,
              authorityEpoch: 2,
              querySeq: req.request?.querySeq ?? 1,
              recallRev: 1,
              localDate: '2026-12-31',
              enabled: true,
              timelineEnabled: true,
              passiveEnabled: true,
              ownerAccountId: handle === 'mori' ? '88001' : '88002',
              seen: false,
              dismissed: false,
              muted: false,
              hasHistory: true,
              yearCount: 1,
              totalCount: 1,
              years: [{ year: 2025, count: 1 }],
              items: [
                {
                  partitionId: pid,
                  postId: handle === 'mori' ? '2001' : '1002',
                  authorHandle: handle,
                  authorName: handle === 'mori' ? 'Mori' : 'Alice',
                  authorAccountId: handle === 'mori' ? '88001' : '88002',
                  publishedDate: '2025-12-31',
                  publishedMonth: '2025-12',
                  publishedAtMs: Date.UTC(2025, 11, 31, 9, 0, 0),
                  text: `共享模式回顾条目-${handle}`,
                  isExcerpt: false,
                  externalLinks: [],
                  source: 'official_archive',
                  updatedAtMs: 100,
                },
              ],
            };
          }
          if (req.type === 'library' && req.action === 'list') {
            return {
              ok: true,
              message: 'ok',
              partitions: [
                {
                  partitionId: 'part_legacy_alice',
                  displayHandle: 'alice',
                  mode: 'EXT_IDB',
                  paired: true,
                },
              ],
            };
          }
          if (req.type === 'library' && req.action === 'grantRecall') {
            return {
              ok: false,
              missingRecallBaseCapability: true,
              message: '请在桌面配对管理中检查权限',
            };
          }
          return { ok: true };
        }),
      },
      storage: {
        local: {
          get: vi.fn(async () => ({
            'filter.v1.alice': { enabled: true, blocked: [], allowed: [] },
          })),
        },
      },
      tabs: {
        query: vi.fn(async (q: { active?: boolean }) => {
          if (q.active) {
            return [{ id: 999, url: 'chrome-extension://testext/workbench.html?tabId=88&viewer=alice&section=recall' }];
          }
          return tabs.map(t => ({ id: t.id, url: t.url }));
        }),
        sendMessage: vi.fn(async (tabId: number, msg: { type?: string }) => {
          const found = tabs.find(t => t.id === tabId);
          if (!found) throw new Error('No tab');
          if (msg.type === 'filter.viewer') return found.viewer;
          if (msg.type === 'filter.visibility') return { showing: false, count: 0 };
          return null;
        }),
      },
    });

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<ExtensionWorkbench />);
    });
    await flush();

    // 1. Select legacy 4-cap pairing (`@alice`): must display "请在桌面配对管理中检查权限" and HIDE "申请管理回顾"!
    const partBtns1 = container.querySelectorAll<HTMLButtonElement>('[data-testid="recall-partition"]');
    expect(partBtns1.length).toBe(2);
    await act(async () => {
      partBtns1[0]!.click();
    });
    await flush();

    expect(container.textContent).toContain('共享模式回顾条目-alice');
    expect(container.textContent).toContain('仅本次查看，不会取消已设置的提醒');
    expect(container.textContent).toContain('请在桌面配对管理中检查权限');
    const legacyGrantBtnInRecall = [...container.querySelectorAll('button')].find(b =>
      b.textContent?.includes('申请管理回顾'),
    );
    expect(legacyGrantBtnInRecall).toBeUndefined();

    // 2. Switch partition inside RecallWorkbench to 5-cap pairing (`@mori`): shows "申请管理回顾", approves on click!
    const switchAccountBtn = [...container.querySelectorAll('button')].find(b =>
      b.textContent?.includes('切换账号'),
    )!;
    await act(async () => {
      switchAccountBtn.click();
    });
    await flush();

    const partBtns2 = container.querySelectorAll<HTMLButtonElement>('[data-testid="recall-partition"]');
    await act(async () => {
      partBtns2[1]!.click();
    });
    await flush();

    expect(container.textContent).toContain('共享模式回顾条目-mori');
    expect(container.textContent).not.toContain('请在桌面配对管理中检查权限');
    const requestSubGrantBtn = [...container.querySelectorAll('button')].find(b =>
      b.textContent?.includes('申请管理回顾'),
    )!;
    expect(requestSubGrantBtn).toBeTruthy();

    await act(async () => {
      requestSubGrantBtn.click();
    });
    await flush();
    expect(moriGranted).toBe(true);
    expect(
      [...container.querySelectorAll('button')].find(b => b.textContent?.includes('申请管理回顾')),
    ).toBeUndefined();

    // Verify Recall Settings shows notifications closed / unavailable (canNotify=false) and never claims enabled
    const recallSettingsBtn = [...container.querySelectorAll('button')].find(b =>
      b.textContent?.includes('回顾设置'),
    )!;
    await act(async () => {
      recallSettingsBtn.click();
    });
    await flush();
    expect(container.textContent).not.toContain('已开启本机通知');

    // 3. Open Settings & Storage (`Library.tsx` pairing mode) on legacy `@alice`:
    // clicking `申请管理回顾` rejects legacy pairing, shows "请在桌面配对管理中检查权限", and hides the sub-scope button!
    const settingsNavBtn = [...container.querySelectorAll('button')].find(b =>
      b.textContent?.includes('设置与存储'),
    )!;
    await act(async () => {
      settingsNavBtn.click();
    });
    await flush();

    const pairingGrantBtn = container.querySelector<HTMLButtonElement>('[data-testid="xh-pairing-grant-recall"]')!;
    expect(pairingGrantBtn).toBeTruthy();
    await act(async () => {
      pairingGrantBtn.click();
    });
    await flush();

    expect(container.querySelector('[data-testid="xh-pairing-grant-recall"]')).toBeNull();
    const missingBaseStatus = container.querySelector('[data-testid="xh-pairing-missing-base-permission"]');
    expect(missingBaseStatus?.textContent).toBe('请在桌面配对管理中检查权限');

    await act(async () => root.unmount());
  });
});
