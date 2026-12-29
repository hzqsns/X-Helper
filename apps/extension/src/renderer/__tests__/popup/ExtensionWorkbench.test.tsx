// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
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
  storageByViewer: Record<string, { enabled: boolean; blocked: string[]; allowed: string[] }>;
}) {
  window.history.replaceState({}, '', `/workbench.html${options.search}`);
  const saveCalls: unknown[] = [];

  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: {
      getURL: (page: string) => `chrome-extension://testext/${page}`,
      sendMessage: vi.fn(async (msg: unknown) => {
        const req = msg as { type?: string };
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

    expect(container.querySelector('textarea[name="blocked"]')).toBeNull();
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

    expect(container.querySelector('textarea[name="blocked"]')).toBeNull();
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

    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[name="blocked"]')!;
    expect(textarea).toBeTruthy();
    expect(textarea.value).toContain('@mori');

    // Now tab 42 switches account from @alice to @bob and user focuses back on the workbench
    tabs[0]!.viewer = 'bob';
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flush();

    expect(container.querySelector('textarea[name="blocked"]')).toBeNull();
    expect(container.textContent).not.toContain('@mori');
    expect(container.textContent).not.toContain('@other');
    expect(container.textContent).toContain('来源 X 标签页已关闭或登录账号已变化');
    expect(saveCalls).toHaveLength(0);

    await act(async () => root.unmount());
  });
});
