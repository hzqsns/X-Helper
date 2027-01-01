// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import {
  createDefaultRecallHostState,
  isRecallRequest,
  type AuthorityLedgerRecord,
  type RecallHostState,
  type RecallPartition,
  type RecallPlan,
  type RecallPort,
  type RecallReplySuccess,
  type RecallRequest,
  type StoredTimelineRecord,
} from '@xh/contracts';
import { runRecallCommand } from '@xh/domain/timeline';
import { RecallWorkbench, type RecallWorkbenchProps } from '../../recall';
import * as recallModel from '../../recall/model';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let activeRoots: Root[] = [];

// The archive importer uses the reader's local day. Keep it in the same zone
// as the synthetic service, even when the CI host uses UTC or Pacific time.
function useArchiveFixtureClock() {
  const clock = { localDate: '2026-12-31', timeZone: 'Asia/Shanghai' };
  vi.spyOn(recallModel, 'getLocalCivilDateAndZone').mockReturnValue(clock);
  return clock;
}

afterEach(async () => {
  for (const root of activeRoots) {
    await act(async () => {
      root.unmount();
    });
  }
  activeRoots = [];
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

async function flushUi(ticks = 48) {
  await act(async () => {
    for (let i = 0; i < ticks; i += 1) {
      await Promise.resolve();
    }
  });
}

async function mountWorkbench(
  port: RecallWorkbenchProps['port'],
  extraProps?: { notice?: string | null; onDismissNotice?: () => void },
) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  activeRoots.push(root);
  await act(async () => {
    root.render(<RecallWorkbench port={port} {...extraProps} />);
  });
  await flushUi();
  return { container, root };
}

function makePartition(overrides?: Partial<RecallPartition>): RecallPartition {
  return {
    partitionId: 'part_01mori',
    authorityEpoch: 3,
    displayHandle: 'mori',
    stableAccountId: '10001',
    mode: 'EXT_IDB',
    canManage: true,
    canImport: true,
    canNotify: true,
    ...overrides,
  };
}

function makePost(
  postId: string,
  publishedDate: string,
  text: string,
  overrides?: Partial<StoredTimelineRecord>,
): StoredTimelineRecord {
  return {
    partitionId: 'part_01mori',
    postId,
    authorHandle: 'mori',
    authorName: 'Mori',
    publishedDate,
    publishedMonth: publishedDate.slice(0, 7),
    text,
    isExcerpt: false,
    externalLinks: [],
    source: 'official_archive',
    updatedAtMs: 1704000000000,
    authorAccountId: '10001',
    ...overrides,
  };
}

function makeSuccessReply(
  req: RecallRequest,
  overrides?: Partial<RecallReplySuccess>,
): RecallReplySuccess {
  return {
    ok: true,
    partitionId: req.partitionId,
    authorityEpoch: req.authorityEpoch,
    querySeq: req.querySeq,
    recallRev: 1,
    localDate: '2026-12-31',
    enabled: true,
    timelineEnabled: true,
    passiveEnabled: true,
    ownerAccountId: '10001',
    seen: false,
    dismissed: false,
    muted: false,
    hasHistory: true,
    yearCount: 0,
    totalCount: 0,
    years: [],
    items: [],
    ...overrides,
  };
}

describe('RecallWorkbench dual-host F05 UI (@xh/ui/recall)', () => {
  it('acknowledges a background result only after a foreground recheck, once per day', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    let acknowledgments = 0;
    try {
      const { container } = await mountWorkbench({
        partitions: async () => [makePartition()],
        run: async req => {
          if (req.op === 'update' && req.action === 'seen') acknowledgments++;
          return makeSuccessReply(req, {
            seen: acknowledgments > 0,
            yearCount: 1,
            totalCount: 1,
            years: [{ year: 2025, count: 1 }],
            items: [makePost('1004', '2025-12-31', '后台加载的记录')],
          });
        },
        grant: async () => false,
        requestPermission: async () => false,
      });
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="recall-partition"]')!.click();
      });
      expect(container.textContent).toContain('后台加载的记录');
      expect(acknowledgments).toBe(0);
      visibility.mockReturnValue('visible');
      for (let i = 0; i < 2; i++) {
        await act(async () => {
          document.dispatchEvent(new Event('visibilitychange'));
        });
        expect(acknowledgments).toBe(1);
      }
    } finally {
      visibility.mockRestore();
    }
  });

  it('enforces blank partition selection gate with zero premature queries and supports numeric keyboard shortcut selection', async () => {
    const partitions: RecallPartition[] = [
      makePartition({ partitionId: 'part_01mori', displayHandle: 'mori' }),
      makePartition({
        partitionId: 'part_02alice',
        displayHandle: 'alice',
        stableAccountId: '20002',
        mode: 'SHARED_SQLITE',
      }),
    ];
    const requests: RecallRequest[] = [];

    const port: RecallPort = {
      partitions: async () => partitions,
      run: async req => {
        expect(isRecallRequest(req)).toBe(true);
        requests.push(req);
        return makeSuccessReply(req, {
          partitionId: 'part_02alice',
          ownerAccountId: '20002',
          hasHistory: false,
          emptyReason: 'no_timeline_history',
        });
      },
      grant: async () => false,
      requestPermission: async () => false,
    };

    const { container } = await mountWorkbench(port);

    // Zero recall content queries before explicit selection
    expect(requests).toHaveLength(0);
    const partButtons = container.querySelectorAll<HTMLButtonElement>('[data-testid="recall-partition"]');
    expect(partButtons).toHaveLength(2);
    expect(container.textContent).toContain('请先选择要查看的本机账号（@mori / @alice）');
    expect(container.textContent).not.toMatch(/分区|epoch|子范围/i);
    expect(container.querySelector('main')).toBeNull();
    expect(container.querySelector('section[aria-label="那年今日账号选择"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="recall-list"]')).toBeNull();

    // Press keyboard '2' to select @alice
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
    });
    await flushUi();

    expect(requests).toHaveLength(1);
    expect(requests[0]?.partitionId).toBe('part_02alice');
    expect(requests[0]?.op).toBe('list');
    expect(container.textContent).toContain('仅展示本机收录的本人发帖，手机发帖可能有缺口');
  });

  it('verifies official X archive ownership locally, blocks cross-account archive, and sends frame-safe chunked op=import after confirmation', async () => {
    const requests: RecallRequest[] = [];
    let importedPosts: StoredTimelineRecord[] = [];

    const port: RecallPort = {
      partitions: async () => [makePartition()],
      run: async req => {
        expect(isRecallRequest(req)).toBe(true);
        requests.push(req);
        if (req.op === 'import') {
          importedPosts = [...importedPosts, ...(req.posts ?? [])];
          return makeSuccessReply(req, {
            recallRev: 2,
            imported: req.posts?.length ?? 0,
            hasHistory: true,
            yearCount: 1,
            totalCount: 2,
            years: [{ year: 2025, count: 2 }],
            items: importedPosts,
          });
        }
        return makeSuccessReply(req, {
          recallRev: importedPosts.length > 0 ? 2 : 1,
          hasHistory: importedPosts.length > 0,
          yearCount: importedPosts.length > 0 ? 1 : 0,
          totalCount: importedPosts.length,
          years: importedPosts.length > 0 ? [{ year: 2025, count: importedPosts.length }] : [],
          items: importedPosts,
        });
      },
      grant: async () => true,
      requestPermission: async () => false,
    };

    const { container } = await mountWorkbench(port);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="recall-partition"]')!.click();
    });
    await flushUi();

    const fileInput = container.querySelector<HTMLInputElement>('[data-testid="recall-files"]')!;

    // 1. Cross-account archive must be rejected locally without sending op=import
    const wrongAccountJs = new File(
      [
        'window.YTD.account.part0 = [{"account":{"accountId":"99999","username":"other_user","accountDisplayName":"Other"}}];',
      ],
      'account.js',
      { type: 'application/javascript' },
    );
    const tweetsJs = new File(
      [
        'window.YTD.tweets.part0 = [' +
          '{"tweet":{"id_str":"5001","created_at":"Wed Dec 31 09:00:00 +0000 2025","full_text":"今天下班绕到江边看日落。","entities":{"urls":[]}}},' +
          '{"tweet":{"id_str":"5002","created_at":"Wed Dec 31 10:00:00 +0000 2025","full_text":"RT Technical notes on RT scheduling","entities":{"urls":[]}}},' +
          '{"tweet":{"id_str":"5003","created_at":"Wed Dec 31 11:00:00 +0000 2025","full_text":"RT @bob: pure repost excluded","entities":{"urls":[]}}}' +
          '];',
      ],
      'tweets.js',
      { type: 'application/javascript' },
    );

    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [wrongAccountJs, tweetsJs],
    });
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flushUi();

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('不一致');
    expect(container.querySelector('[data-testid="recall-import"]')).toBeNull();
    expect(requests.some(r => r.op === 'import')).toBe(false);

    // 2. Valid matching archive pauses at explicit Ownership Verification card before importing
    const matchingAccountJs = new File(
      [
        'window.YTD.account.part0 = [{"account":{"accountId":"10001","username":"mori","accountDisplayName":"Mori"}}];',
      ],
      'account.js',
      { type: 'application/javascript' },
    );
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [matchingAccountJs, tweetsJs],
    });
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flushUi();

    const confirmImportBtn = container.querySelector<HTMLButtonElement>('[data-testid="recall-import"]');
    expect(confirmImportBtn).not.toBeNull();
    expect(container.textContent).toContain('请核对官方档案账号归属');
    expect(container.textContent).toContain('共识别 2 条本人原创与自串推');
    expect(requests.some(r => r.op === 'import')).toBe(false);

    await act(async () => {
      confirmImportBtn!.click();
    });
    await flushUi();

    const importReqs = requests.filter(r => r.op === 'import');
    expect(importReqs).toHaveLength(1);
    expect(importReqs[0]?.confirmOwner).toBe(true);
    expect(importReqs[0]?.ownerAccountId).toBe('10001');
    expect(importReqs[0]?.posts?.map(p => p.postId)).toEqual(['5001', '5002']);
    expect(container.querySelector('[data-testid="recall-list"]')?.textContent).toContain(
      '今天下班绕到江边看日落。',
    );
  });

  it('supports cross-year grouping, pagination deduplication, preview-truncated multi-chunk detail vs excerpt badge, and discards cross-midnight pages', async () => {
    const requests: RecallRequest[] = [];
    let simulateMidnightOnLoadMore = false;
    let firstPostVisibleAtAcknowledgment = false;

    const p2025Early = makePost('1001', '2025-12-31', '截短传输的本机长文开头…', {
      isPreviewTruncated: true,
      isExcerpt: false,
      source: 'official_archive',
    });
    const p2023First = makePost('1002', '2023-12-31', '网页被动收录的折叠节选内容', {
      isExcerpt: true,
      source: 'web_passive',
    });
    const p2023Second = makePost('1003', '2023-12-31', '2023 年同日第二条记录');

    const port: RecallPort = {
      partitions: async () => [makePartition()],
      run: async req => {
        expect(isRecallRequest(req)).toBe(true);
        requests.push(req);

        if (req.op === 'update' && req.action === 'seen') {
          firstPostVisibleAtAcknowledgment = Boolean(
            document.querySelector('[data-testid="recall-list"] [data-post-id="1001"] p')?.isConnected,
          );
          return makeSuccessReply(req, { recallRev: 2, seen: true });
        }
        if (req.op === 'detail' && req.postId === '1001') {
          if (!req.cursor) {
            return makeSuccessReply(req, {
              recallRev: 2,
              seen: true,
              items: [makePost('1001', '2025-12-31', '本机完整长文第一段，')],
              nextCursor: 'detail-c2',
            });
          }
          return makeSuccessReply(req, {
            recallRev: 2,
            seen: true,
            items: [makePost('1001', '2025-12-31', '本机完整长文第二段收尾。')],
            nextCursor: null,
          });
        }
        if (req.op === 'list' && req.cursor === 'page-2') {
          if (simulateMidnightOnLoadMore) {
            return makeSuccessReply(req, {
              localDate: '2027-01-01',
              recallRev: 2,
              seen: false,
              yearCount: 1,
              totalCount: 1,
              years: [{ year: 2024, count: 1 }],
              items: [makePost('9999', '2024-01-01', '跨午夜旧页不应追加')],
              nextCursor: null,
            });
          }
          return makeSuccessReply(req, {
            recallRev: 2,
            seen: true,
            yearCount: 2,
            totalCount: 3,
            years: [
              { year: 2025, count: 1 },
              { year: 2023, count: 2 },
            ],
            items: [p2023Second],
            nextCursor: null,
          });
        }
        if (req.op === 'list' && simulateMidnightOnLoadMore) {
          return makeSuccessReply(req, {
            localDate: '2027-01-01',
            recallRev: 3,
            seen: true,
            yearCount: 1,
            totalCount: 1,
            years: [{ year: 2024, count: 1 }],
            items: [makePost('2001', '2024-01-01', '元旦首屏新鲜记录')],
            nextCursor: null,
          });
        }
        return makeSuccessReply(req, {
          recallRev: requests.some(r => r.action === 'seen') ? 2 : 1,
          seen: requests.some(r => r.action === 'seen'),
          yearCount: 2,
          totalCount: 3,
          years: [
            { year: 2025, count: 1 },
            { year: 2023, count: 2 },
          ],
          items: [p2025Early, p2023First],
          nextCursor: 'page-2',
        });
      },
      grant: async () => true,
      requestPermission: async () => false,
    };

    const { container } = await mountWorkbench(port);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="recall-partition"]')!.click();
    });
    await flushUi();

    // Verify `seen` was recorded and page 1 refreshed once to rebind cursor to recallRev=2
    expect(requests.some(r => r.op === 'update' && r.action === 'seen')).toBe(true);
    expect(firstPostVisibleAtAcknowledgment).toBe(true);

    // Check badges: p2025Early (`isPreviewTruncated: true, isExcerpt: false`) has NO `节选` badge, p2023First (`isExcerpt: true`) HAS `节选` badge
    const card1001 = container.querySelector<HTMLElement>('[data-post-id="1001"]')!;
    const card1002 = container.querySelector<HTMLElement>('[data-post-id="1002"]')!;
    expect(card1001.textContent).toContain('X 档案');
    expect(card1001.textContent).not.toContain('节选');
    expect(card1002.textContent).toContain('网页收录');
    expect(card1002.textContent).toContain('节选');

    // Expand p2025Early -> concatenates multi-chunk op=detail
    const expandBtn = Array.from(card1001.querySelectorAll('button')).find(
      b => b.textContent === '展开',
    )!;
    await act(async () => {
      expandBtn.click();
    });
    await flushUi();
    expect(card1001.textContent).toContain('本机完整长文第一段，本机完整长文第二段收尾。');

    // Load page 2 -> reuses same querySeq and merges 2023 post under single 2023 heading
    const loadMoreBtn = Array.from(container.querySelectorAll('button')).find(
      b => b.textContent === '加载更多',
    )!;
    await act(async () => {
      loadMoreBtn.click();
    });
    await flushUi();

    const yearHeadings = Array.from(container.querySelectorAll('.xh-recall-year-title')).map(
      h => h.textContent,
    );
    expect(yearHeadings).toEqual(['2025 年 12 月 31 日', '2023 年 12 月 31 日']);
    expect(container.textContent).toContain('2023 年同日第二条记录');

    // Now test cross-midnight stale page rejection: reload initial paged state and inject midnight crossover on Load More
    await act(async () => {
      const allBtn = Array.from(container.querySelectorAll('button')).find(b =>
        b.textContent?.includes('全部'),
      )!;
      allBtn.click();
    });
    await flushUi();

    simulateMidnightOnLoadMore = true;
    const loadMoreAgain = Array.from(container.querySelectorAll('button')).find(
      b => b.textContent === '加载更多',
    )!;
    await act(async () => {
      loadMoreAgain.click();
    });
    await flushUi();

    expect(container.textContent).not.toContain('跨午夜旧页不应追加');
    expect(container.textContent).toContain('元旦首屏新鲜记录');
  });

  it('jumps to post month with bidirectional loading, restores year filter & focus on return, and falls back gracefully if post disappeared', async () => {
    let post2023Visible = true;
    const p2023First = makePost('3001', '2023-12-31', '2023 年第一条记录');
    const p2023Second = makePost('3002', '2023-12-31', '2023 年第二条保留记录');

    const port: RecallPort = {
      partitions: async () => [makePartition()],
      run: async req => {
        expect(isRecallRequest(req)).toBe(true);
        if (req.op === 'month') {
          if (req.month === '2023-11') {
            return makeSuccessReply(req, { items: [], month: '2023-11' });
          }
          if (req.month === '2024-01') {
            return makeSuccessReply(req, {
              items: [makePost('3099', '2024-01-03', '2024 年 1 月跨月记录')],
              month: '2024-01',
            });
          }
          return makeSuccessReply(req, {
            items: [p2023First, p2023Second],
            month: '2023-12',
          });
        }
        const items = post2023Visible ? [p2023First, p2023Second] : [p2023Second];
        return makeSuccessReply(req, {
          seen: true,
          yearCount: 1,
          totalCount: items.length,
          years: [{ year: 2023, count: items.length }],
          items,
        });
      },
      grant: async () => true,
      requestPermission: async () => false,
    };

    const { container } = await mountWorkbench(port);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="recall-partition"]')!.click();
    });
    await flushUi();

    // Filter to 2023
    const year2023Btn = Array.from(container.querySelectorAll('button')).find(b =>
      b.textContent?.includes('3 年前'),
    )!;
    await act(async () => {
      year2023Btn.click();
    });
    await flushUi();

    // Jump to month from post 3001
    const card3001 = container.querySelector<HTMLElement>('[data-post-id="3001"]')!;
    const jumpMonthBtn = Array.from(card3001.querySelectorAll('button')).find(
      b => b.textContent === '查看当月',
    )!;
    await act(async () => {
      jumpMonthBtn.click();
    });
    await flushUi();

    expect(
      container.querySelector('[data-post-id="3001"]')?.getAttribute('aria-current'),
    ).toBe('true');

    // Load previous empty month (2023-11) and next month (2024-01)
    const prevMonthBtn = Array.from(container.querySelectorAll('button')).find(b =>
      b.textContent?.includes('加载上一月（2023 年 11 月）'),
    )!;
    await act(async () => {
      prevMonthBtn.click();
    });
    await flushUi();
    expect(container.textContent).toContain('该月暂无本机收录的发帖记录');
    expect(container.textContent).toContain('仅展示本机收录的本人发帖，手机发帖可能有缺口');

    const nextMonthBtn = Array.from(container.querySelectorAll('button')).find(b =>
      b.textContent?.includes('加载下一月（2024 年 1 月）'),
    )!;
    await act(async () => {
      nextMonthBtn.click();
    });
    await flushUi();
    expect(container.textContent).toContain('2024 年 1 月跨月记录');

    // Simulate post 3001 disappearing before returning via Escape
    post2023Visible = false;
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flushUi();

    expect(container.textContent).toContain('这条记录已不可用');
    const neighborJumpBtn = Array.from(
      container.querySelector('[data-post-id="3002"]')!.querySelectorAll('button'),
    ).find(b => b.textContent === '查看当月')!;
    expect(document.activeElement).toBe(neighborJumpBtn);
  });

  it('handles hiding last post with focus-to-undo, hidden content manager, date mute confirmation with inert background, and today dismiss/restore', async () => {
    const hiddenIds = new Set<string>();
    const mutedDays = new Set<string>();
    let dismissed = false;
    const solePost = makePost('4001', '2025-12-31', '唯一一条跨年往事');
    const hiddenRequests: RecallRequest[] = [];

    const port: RecallPort = {
      partitions: async () => [makePartition()],
      run: async req => {
        expect(isRecallRequest(req)).toBe(true);
        if (req.op === 'update') {
          if (req.action === 'hidePost' && req.postId) hiddenIds.add(req.postId);
          if (req.action === 'showPost' && req.postId) hiddenIds.delete(req.postId);
          if (req.action === 'muteDate' && req.monthDay) mutedDays.add(req.monthDay);
          if (req.action === 'unmuteDate' && req.monthDay) mutedDays.delete(req.monthDay);
          if (req.action === 'dismiss') dismissed = true;
          if (req.action === 'restoreToday') dismissed = false;
        }
        if (req.op === 'hidden') {
          hiddenRequests.push(req);
          if (req.monthDay) {
            return makeSuccessReply(req, {
              items: hiddenIds.has('4001') ? [solePost] : [],
            });
          }
          return makeSuccessReply(req, {
            hiddenDates:
              hiddenIds.size > 0 || mutedDays.size > 0
                ? [{ monthDay: '12-31', count: hiddenIds.size, muted: mutedDays.has('12-31') }]
                : [],
          });
        }
        const visible =
          !hiddenIds.has('4001') && !mutedDays.has('12-31') ? [solePost] : [];
        return makeSuccessReply(req, {
          seen: true,
          dismissed,
          muted: mutedDays.has('12-31'),
          hasHistory: true,
          yearCount: visible.length > 0 ? 1 : 0,
          totalCount: visible.length,
          years: visible.length > 0 ? [{ year: 2025, count: 1 }] : [],
          items: visible,
        });
      },
      grant: async () => true,
      requestPermission: async () => false,
    };

    const { container } = await mountWorkbench(port);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="recall-partition"]')!.click();
    });
    await flushUi();

    // Hide sole post -> moves focus to Undo (`recall-restore`) and does NOT leak hidden count in empty state
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="recall-hide"]')!.click();
    });
    await flushUi();

    const undoBtn = container.querySelector<HTMLButtonElement>('[data-testid="recall-restore"]')!;
    expect(container.textContent).toContain('已从回顾中隐藏，原帖仍保留');
    expect(document.activeElement).toBe(undoBtn);
    expect(container.textContent).toContain('往年今日暂无可回顾的记录');

    // Open Manage Hidden Content (`recall-hidden`) -> first query omits monthDay and hides raw post body
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="recall-hidden"]')!.click();
    });
    await flushUi();

    expect(hiddenRequests[0]?.monthDay).toBeUndefined();
    expect(container.textContent).toContain('12 月 31 日');
    expect(container.textContent).toContain('1 条已隐藏');
    expect(container.textContent).not.toContain('唯一一条跨年往事');

    // Expand detail for 12-31 -> shows post and restores via `recall-restore`
    const expandDayBtn = Array.from(container.querySelectorAll('button')).find(
      b => b.textContent === '展开详情',
    )!;
    await act(async () => {
      expandDayBtn.click();
    });
    await flushUi();

    expect(container.textContent).toContain('唯一一条跨年往事');
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="recall-restore"]')!.click();
    });
    await flushUi();
    expect(hiddenIds.has('4001')).toBe(false);

    // Return to recall view via Escape
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flushUi();
    expect(container.textContent).toContain('唯一一条跨年往事');

    // Open Date Mute modal -> verify `role="dialog" aria-modal="true"` and background `inert`
    const muteDateBtn = Array.from(container.querySelectorAll('button')).find(b =>
      b.textContent?.includes('每年都跳过 12 月 31 日'),
    )!;
    await act(async () => {
      muteDateBtn.click();
    });
    await flushUi();

    const dialog = container.querySelector('[role="dialog"][aria-modal="true"]');
    expect(dialog).not.toBeNull();
    expect(container.querySelector('[inert]')).not.toBeNull();

    // Cancel via Escape restores focus to trigger
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flushUi();
    expect(container.querySelector('[role="dialog"]')).toBeNull();

    // Today dismiss (`今天收起`) -> switches to Month View with `今天已收起` + `重新查看`
    const dismissBtn = Array.from(container.querySelectorAll('button')).find(
      b => b.textContent === '今天收起',
    )!;
    await act(async () => {
      dismissBtn.click();
    });
    await flushUi();
    expect(container.textContent).toContain('今天已收起');

    const restoreTodayBtn = Array.from(container.querySelectorAll('button')).find(
      b => b.textContent === '重新查看',
    )!;
    await act(async () => {
      restoreTodayBtn.click();
    });
    await flushUi();
    expect(container.querySelector('[data-testid="recall-list"]')).not.toBeNull();
  });

  it('enforces read-only session notice, sub-scope grant flow, timeout unconfirmed masking, frozen/unavailable errors, and live revocation wipe', async () => {
    let canManage = false;
    let grantResult = false;
    let nextHideTimeout = false;
    let simulatedError: string | null = null;
    let partitionAvailable = true;
    const listeners = new Set<() => void>();
    const requests: RecallRequest[] = [];

    const port: RecallPort = {
      partitions: async () =>
        partitionAvailable
          ? [makePartition({ mode: 'SHARED_SQLITE', canManage, canNotify: false })]
          : [],
      run: async req => {
        expect(isRecallRequest(req)).toBe(true);
        requests.push(req);
        if (simulatedError) {
          return { ok: false, error: simulatedError };
        }
        if (req.op === 'update' && req.action === 'hidePost' && nextHideTimeout) {
          return { ok: false, error: 'TIMEOUT_UNCONFIRMED' };
        }
        return makeSuccessReply(req, {
          seen: false,
          yearCount: 1,
          totalCount: 1,
          years: [{ year: 2025, count: 1 }],
          items: [makePost('6001', '2025-12-31', '绝密往事在未确认或撤权时不可残留')],
        });
      },
      grant: async () => {
        if (grantResult) canManage = true;
        return grantResult;
      },
      requestPermission: async () => false,
      subscribe: listener => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };

    const { container } = await mountWorkbench(port);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="recall-partition"]')!.click();
    });
    await flushUi();

    // Read-only mode: does NOT write `seen`, shows exact read-only notice, hides `recall-hidden`
    expect(requests.some(r => r.action === 'seen')).toBe(false);
    expect(container.textContent).toContain('仅本次查看，不会取消已设置的提醒');
    expect(container.querySelector('[data-testid="recall-hidden"]')).toBeNull();

    // Denied grant shows desktop pairing permission hint without looping
    const grantBtn = Array.from(container.querySelectorAll('button')).find(
      b => b.textContent === '申请管理回顾',
    )!;
    await act(async () => {
      grantBtn.click();
    });
    await flushUi();
    expect(container.textContent).toContain('请在桌面配对管理中检查权限');

    // Now approve grant externally via subscribe
    canManage = true;
    grantResult = true;
    await act(async () => {
      for (const fn of listeners) fn();
    });
    await flushUi();

    // Simulate TIMEOUT_UNCONFIRMED on hidePost -> masks post text and shows "状态待核对"
    nextHideTimeout = true;
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="recall-hide"]')!.click();
    });
    await flushUi();
    expect(container.textContent).toContain('状态待核对');
    expect(container.textContent).not.toContain('绝密往事在未确认或撤权时不可残留');

    // Simulate MIGRATION_FROZEN & CORE_UNAVAILABLE -> never disguised as 0 records
    nextHideTimeout = false;
    simulatedError = 'MIGRATION_FROZEN';
    const recheckBtn = Array.from(container.querySelectorAll('button')).find(
      b => b.textContent === '重新核对',
    )!;
    await act(async () => {
      recheckBtn.click();
    });
    await flushUi();
    expect(container.textContent).toContain('资料迁移中，回顾已暂停');

    simulatedError = 'CORE_UNAVAILABLE';
    const retryBtn = Array.from(container.querySelectorAll('button')).find(
      b => b.textContent === '重试',
    )!;
    await act(async () => {
      retryBtn.click();
    });
    await flushUi();
    expect(container.textContent).toContain('桌面服务不可用，暂时无法读取回顾');

    // Simulate live account revocation -> wipes all state and drops to partition gate
    partitionAvailable = false;
    await act(async () => {
      for (const fn of listeners) fn();
    });
    await flushUi();
    expect(container.textContent).toContain('请重新选择有权查看的本机账号');
    expect(container.textContent).not.toContain('绝密往事');
  });

  it('manages Phase 5 desensitized local notifications, permission denial, account switch confirmation, clock reset, and non-sending preview', async () => {
    const requestPermission = vi.fn(async () => false);
    const scheduleCalls: RecallRequest[] = [];
    let currentPlan: RecallPlan = {
      enabled: false,
      time: '09:00',
      version: 1,
      otherPartition: true,
      clockError: true,
    };

    const port: RecallPort = {
      partitions: async () => [
        makePartition({
          partitionId: 'part_shared_ext',
          displayHandle: 'shared_ext',
          mode: 'SHARED_SQLITE',
          canNotify: false,
        }),
        makePartition({
          partitionId: 'part_01mori',
          displayHandle: 'mori',
          mode: 'SHARED_SQLITE',
          canNotify: true,
        }),
      ],
      run: async req => {
        expect(isRecallRequest(req)).toBe(true);
        if (req.op === 'plan') {
          return makeSuccessReply(req, { plan: currentPlan });
        }
        if (req.op === 'schedule') {
          scheduleCalls.push(req);
          currentPlan = {
            ...currentPlan,
            enabled: req.enabled ?? currentPlan.enabled,
            time: req.time ?? currentPlan.time,
            clockError: req.correctClock ? false : currentPlan.clockError,
            otherPartition: req.confirmSwitch ? false : currentPlan.otherPartition,
            version: currentPlan.version + 1,
          };
          return makeSuccessReply(req, { plan: currentPlan });
        }
        return makeSuccessReply(req, {
          seen: true,
          yearCount: 1,
          totalCount: 1,
          years: [{ year: 2025, count: 1 }],
          items: [makePost('7001', '2025-12-31', '不外露于通知的本机原文')],
        });
      },
      grant: async () => true,
      requestPermission,
    };

    const { container } = await mountWorkbench(port);

    // 1. Shared browser (`canNotify: false`) displays "在桌面端设置通知" and never requests permission
    await act(async () => {
      container.querySelectorAll<HTMLButtonElement>('[data-testid="recall-partition"]')[0]!.click();
    });
    await flushUi();
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(b => b.textContent === '回顾设置')!
        .click();
    });
    await flushUi();
    expect(container.textContent).toContain('在桌面端设置通知');
    expect(requestPermission).not.toHaveBeenCalled();

    // 2. Switch to desktop delivery host (`canNotify: true`)
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(b => b.textContent === '切换账号')!
        .click();
    });
    await flushUi();
    await act(async () => {
      container.querySelectorAll<HTMLButtonElement>('[data-testid="recall-partition"]')[1]!.click();
    });
    await flushUi();
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(b => b.textContent === '回顾设置')!
        .click();
    });
    await flushUi();

    expect(requestPermission).not.toHaveBeenCalled();
    expect(container.textContent).toContain('投递端：桌面端');

    // Preview notification neither calls requestPermission nor schedules a notification, and leaks zero sensitive data
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(b => b.textContent === '预览通知')!
        .click();
    });
    await flushUi();
    const previewCard = container.querySelector('[aria-label="本机通知脱敏预览"]')!;
    expect(previewCard.textContent).toContain('仅预览，不会发送');
    expect(previewCard.textContent).toContain('那年今日');
    expect(previewCard.textContent).toContain('往年的今天，你留下过记录。点开看看吧。');
    expect(previewCard.textContent).not.toContain('mori');
    expect(previewCard.textContent).not.toContain('不外露于通知的本机原文');
    expect(requestPermission).not.toHaveBeenCalled();

    // Clock anomaly reset requires secondary confirmation
    expect(container.textContent).toContain('系统日期有变，提醒已暂停');
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(b => b.textContent === '校正提醒日期')!
        .click();
    });
    await flushUi();
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain(
      '按今天校正，最早明天恢复。今天不会再提醒。',
    );
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(b => b.textContent === '确认按今天校正')!
        .click();
    });
    await flushUi();
    expect(scheduleCalls[0]?.correctClock).toBe(true);

    // Denied OS permission keeps switch OFF and shows standard message
    const notifySwitch = container.querySelector<HTMLButtonElement>('[aria-label="本机通知"]')!;
    await act(async () => {
      notifySwitch.click();
    });
    await flushUi();
    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(notifySwitch.getAttribute('aria-checked')).toBe('false');
    expect(container.textContent).toContain('通知未开启，仍可在工作台查看');

    // Granted OS permission with `otherPartition: true` prompts account switch confirmation before scheduling
    requestPermission.mockResolvedValueOnce(true);
    await act(async () => {
      notifySwitch.click();
    });
    await flushUi();
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain(
      '改为提醒当前账号？原账号仍可手动回顾。',
    );
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(b => b.textContent === '确认切换提醒账号')!
        .click();
    });
    await flushUi();
    expect(scheduleCalls[1]?.enabled).toBe(true);
    expect(scheduleCalls[1]?.confirmSwitch).toBe(true);
    expect(notifySwitch.getAttribute('aria-checked')).toBe('true');
  });

  it('executes full import -> seen -> detail -> month -> hide -> hidden -> restore -> schedule loop against real runRecallCommand', async () => {
    useArchiveFixtureClock();
    const fixedNowMs = Date.parse('2026-12-31T02:00:00Z'); // 2026-12-31 10:00 Asia/Shanghai
    let ledger: AuthorityLedgerRecord = {
      partitionId: 'part_01mori',
      displayHandle: 'mori',
      displayName: 'Mori',
      stableAccountId: null,
      mode: 'EXT_IDB',
      authorityEpoch: 1,
      activeMigrationId: null,
      migrationPhase: 'IDLE',
      footprintState: 'off',
      dailyDigestEnabled: true,
      clearEpoch: 0,
      footprintMutationRev: 0,
      updatedAtMs: fixedNowMs,
    };
    let hostState: RecallHostState | undefined = createDefaultRecallHostState();
    let storedPosts: StoredTimelineRecord[] = [];
    let permissionGranted = false;

    const port: RecallPort = {
      partitions: async () => [
        {
          partitionId: ledger.partitionId,
          authorityEpoch: ledger.authorityEpoch,
          displayHandle: ledger.displayHandle,
          stableAccountId: ledger.stableAccountId,
          mode: ledger.mode,
          canManage: true,
          canImport: true,
          canNotify: true,
        },
      ],
      run: async request => {
        expect(isRecallRequest(request)).toBe(true);
        const result = runRecallCommand({
          request,
          ledger,
          posts: storedPosts,
          host: hostState,
          context: {
            nowMs: fixedNowMs,
            timeZone: 'Asia/Shanghai',
            canManage: true,
            canImport: true,
            canNotify: true,
            permissionGranted,
            actorId: 'ext-workbench',
            authRev: 1,
          },
        });
        if (result.clear) {
          storedPosts = [];
        }
        if (result.upserts) {
          const map = new Map(storedPosts.map(p => [p.postId, p]));
          for (const u of result.upserts) map.set(u.postId, u);
          storedPosts = [...map.values()];
        }
        if (result.state) {
          ledger = {
            ...ledger,
            stableAccountId: ledger.stableAccountId ?? result.state.ownerAccountId,
            recall: result.state,
          };
        }
        if (result.host) {
          hostState = result.host;
        }
        return result.reply;
      },
      grant: async () => true,
      requestPermission: async () => {
        permissionGranted = true;
        return true;
      },
    };

    const { container } = await mountWorkbench(port);

    // 1. Select unbound partition
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="recall-partition"]')!.click();
    });
    await flushUi();

    // 2. Select official archive files (including a > 2500 char post to trigger real preview truncation)
    const longBody = '冬日江岸漫步长文记录。'.repeat(260) + '【末尾锚点已完整还原】';
    const accountFile = new File(
      [
        'window.YTD.account.part0 = [{"account":{"accountId":"88001","username":"mori","accountDisplayName":"Mori"}}];',
      ],
      'account.js',
      { type: 'application/javascript' },
    );
    const tweetsFile = new File(
      [
        'window.YTD.tweets.part0 = [' +
          JSON.stringify({
            tweet: {
              id_str: '90001',
              created_at: 'Wed Dec 31 08:30:00 +0800 2025',
              full_text: longBody,
              entities: { urls: [] },
            },
          }) +
          ',' +
          JSON.stringify({
            tweet: {
              id_str: '90002',
              created_at: 'Sun Dec 31 20:15:00 +0800 2023',
              full_text: '新家的第一顿晚饭是两碗热汤面。',
              entities: { urls: [] },
            },
          }) +
          '];',
      ],
      'tweets.js',
      { type: 'application/javascript' },
    );

    const fileInput = container.querySelector<HTMLInputElement>('[data-testid="recall-files"]')!;
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [accountFile, tweetsFile],
    });
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flushUi();

    // Confirm first-time owner binding & import
    expect(container.textContent).toContain('当前本机账号尚未记录账号编号');
    expect(container.textContent).not.toMatch(/分区|epoch|子范围/i);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="recall-import"]')!.click();
    });
    await flushUi();

    expect(ledger.recall?.ownerAccountId).toBe('88001');
    expect(ledger.recall?.lastSeenDate).toBe('2026-12-31');
    expect(container.textContent).toContain('2 个年份，2 条记录');

    // 3. Expand preview-truncated long post via real `op=detail`
    const card90001 = container.querySelector<HTMLElement>('[data-post-id="90001"]')!;
    expect(card90001.textContent).not.toContain('【末尾锚点已完整还原】');
    const expandBtn = Array.from(card90001.querySelectorAll('button')).find(
      b => b.textContent === '展开',
    )!;
    await act(async () => {
      expandBtn.click();
    });
    await flushUi();
    expect(card90001.textContent).toContain('【末尾锚点已完整还原】');

    // 4. Hide post 90002 -> open Hidden Manager -> restore post 90002
    const card90002 = container.querySelector<HTMLElement>('[data-post-id="90002"]')!;
    await act(async () => {
      card90002.querySelector<HTMLButtonElement>('[data-testid="recall-hide"]')!.click();
    });
    await flushUi();
    expect(container.textContent).toContain('1 个年份，1 条记录');

    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(b => b.textContent === '回顾设置')!
        .click();
    });
    await flushUi();

    // Enable local notification against real delivery engine
    const notifySwitch = container.querySelector<HTMLButtonElement>('[aria-label="本机通知"]')!;
    await act(async () => {
      notifySwitch.click();
    });
    await flushUi();
    expect(notifySwitch.getAttribute('aria-checked')).toBe('true');
    expect(hostState?.planPartitionId).toBe('part_01mori');

    // Enter Hidden Manager -> expand 12-31 -> restore 90002 -> return to recall list
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="recall-hidden"]')!.click();
    });
    await flushUi();
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(b => b.textContent === '展开详情')!
        .click();
    });
    await flushUi();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="recall-restore"]')!.click();
    });
    await flushUi();
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(b => b.textContent === '‹ 返回那年今日')!
        .click();
    });
    await flushUi();

    expect(container.textContent).toContain('2 个年份，2 条记录');
    expect(container.textContent).toContain('新家的第一顿晚饭是两碗热汤面。');
  });

  it('exposes pre-migration recall management grant entry for paired EXT_IDB partitions and hides it once granted', async () => {
    let recallManagementGranted = false;
    const listeners = new Set<() => void>();
    const grantSpy = vi.fn(async () => {
      recallManagementGranted = true;
      return true;
    });

    const port: RecallWorkbenchProps['port'] = {
      partitions: async () => [
        {
          ...makePartition({ mode: 'EXT_IDB', canManage: true, canImport: true, canNotify: true }),
          paired: true,
          recallManagementGranted,
        },
      ],
      run: async req => {
        expect(isRecallRequest(req)).toBe(true);
        return makeSuccessReply(req, {
          recallRev: 3,
          seen: true,
          yearCount: 1,
          totalCount: 1,
          years: [{ year: 2025, count: 1 }],
          items: [makePost('8101', '2025-12-31', '迁移前已有回顾状态的独立分区记录')],
        });
      },
      grant: grantSpy,
      requestPermission: async () => false,
      subscribe: fn => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };

    const { container } = await mountWorkbench(port);
    expect(container.textContent).toContain('已配对 · 独立存储');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="recall-partition"]')!.click();
    });
    await flushUi();

    // Local EXT_IDB recall management works AND pre-migration grant button is visible
    expect(container.querySelector('[data-testid="recall-hide"]')).not.toBeNull();
    const grantBtn = Array.from(container.querySelectorAll('button')).find(
      b => b.textContent === '申请管理回顾',
    );
    expect(grantBtn).toBeDefined();
    expect(container.textContent).toContain('迁移至桌面共享前需先获得回顾管理授权');

    await act(async () => {
      grantBtn!.click();
    });
    await flushUi();

    expect(grantSpy).toHaveBeenCalledWith('part_01mori');
    expect(container.textContent).not.toContain('申请管理回顾');
    expect(container.textContent).toContain('已获得共享回顾管理权限');

    // If desktop later revokes recallManagementGranted while still paired, subscribe restores the prompt
    recallManagementGranted = false;
    await act(async () => {
      for (const fn of listeners) fn();
    });
    await flushUi();
    expect(container.textContent).toContain('申请管理回顾');
  });

  it('covers AC-F05-16..18: single-partition click gate notice, unconfirmed delivery status, OS permission revocation, read-access FORBIDDEN wipe, and narrow-screen keyboard menu', async () => {
    let readForbidden = false;
    let notifPermGranted = true;
    let planEnabled = true;
    let deliveryState: 'delivering' | 'accepted' | null = 'delivering';
    const listeners = new Set<() => void>();
    const requestPermission = vi.fn(async () => notifPermGranted);
    const runCalls: RecallRequest[] = [];

    const port: RecallWorkbenchProps['port'] = {
      partitions: async () => [makePartition({ mode: 'SHARED_SQLITE', canNotify: true })],
      run: async req => {
        expect(isRecallRequest(req)).toBe(true);
        runCalls.push(req);
        if (readForbidden && (req.op === 'list' || req.op === 'summary' || req.op === 'month')) {
          return { ok: false, error: 'FORBIDDEN', code: 'FORBIDDEN' };
        }
        if (req.op === 'plan') {
          return {
            ...makeSuccessReply(req),
            plan: {
              enabled: planEnabled,
              time: '09:00',
              version: 2,
              otherPartition: false,
              clockError: false,
              deliveryState,
            },
          };
        }
        return makeSuccessReply(req, {
          seen: true,
          yearCount: 1,
          totalCount: 1,
          years: [{ year: 2025, count: 1 }],
          items: [
            makePost('9501', '2025-12-31', '窄屏键盘与撤权防泄露样本', {
              authorHandle: 'mori',
            }),
          ],
        });
      },
      grant: async () => true,
      requestPermission,
      subscribe: fn => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };

    const onDismissNotice = vi.fn();
    const { container } = await mountWorkbench(port, {
      notice: '这条提醒已过期',
      onDismissNotice,
    });

    // AC-F05-17: Even with only 1 local partition, never auto-selects partition and displays expired click notice cleanly
    expect(runCalls).toHaveLength(0);
    expect(container.textContent).toContain('这条提醒已过期');
    expect(container.textContent).not.toContain('窄屏键盘与撤权防泄露样本');

    // Select single partition explicitly
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="recall-partition"]')!.click();
    });
    await flushUi();
    expect(onDismissNotice).toHaveBeenCalled();

    // AC-F05-18: Open "更多 …" menu, navigate items with ArrowDown / ArrowUp, and dismiss via Escape back to trigger
    const moreTrigger = Array.from(container.querySelectorAll('button')).find(
      b => b.textContent === '更多 …',
    )!;
    await act(async () => {
      moreTrigger.click();
    });
    await flushUi();

    const menuEl = container.querySelector<HTMLElement>('[role="menu"]')!;
    const menuItems = Array.from(menuEl.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    expect(menuItems.length).toBeGreaterThanOrEqual(2);
    expect(document.activeElement).toBe(menuItems[0]);

    await act(async () => {
      menuEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(document.activeElement).toBe(menuItems[1]);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flushUi();
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(moreTrigger);

    // AC-F05-16: Enter Settings when today's quota was occupied and crashed in `delivering` state
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(b => b.textContent === '回顾设置')!
        .click();
    });
    await flushUi();
    expect(container.textContent).toContain('今天的通知未能确认，可在这里查看');
    expect(requestPermission).not.toHaveBeenCalled();

    // Simulate OS notification permission revoked externally -> focus/subscribe refreshes plan to disabled without re-prompting
    notifPermGranted = false;
    planEnabled = false;
    deliveryState = null;
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flushUi();
    const notifySwitch = container.querySelector<HTMLButtonElement>('[aria-label="本机通知"]')!;
    expect(notifySwitch.getAttribute('aria-checked')).toBe('false');
    expect(container.textContent).toContain('通知未开启，仍可在工作台查看');
    expect(requestPermission).not.toHaveBeenCalled();

    // Simulate full read-access FORBIDDEN revocation -> wipes post prose/counts/dots and drops to blank partition gate
    readForbidden = true;
    await act(async () => {
      for (const fn of listeners) fn();
    });
    await flushUi();
    expect(container.textContent).toContain('请重新选择有权查看的本机账号');
    expect(container.textContent).not.toContain('窄屏键盘与撤权防泄露样本');
    expect(container.querySelector('[data-testid="recall-list"]')).toBeNull();
  });

  it('reproduces day-flow migration path: extension hide -> undo -> hide -> migrate to desktop mount -> restore same post without INVALID_INPUT or nested main landmarks', async () => {
    const fixedNowMs = Date.parse('2027-01-01T02:00:00Z');
    let ledger: AuthorityLedgerRecord = {
      partitionId: 'part_01mori',
      displayHandle: 'mori',
      displayName: 'Mori',
      stableAccountId: '1874000000000000042',
      mode: 'EXT_IDB',
      authorityEpoch: 1,
      activeMigrationId: null,
      migrationPhase: 'IDLE',
      footprintState: 'off',
      dailyDigestEnabled: true,
      clearEpoch: 0,
      footprintMutationRev: 0,
      updatedAtMs: fixedNowMs,
    };
    const storedPosts: StoredTimelineRecord[] = [
      makePost('5000002024', '2024-01-01', '工作区离线归档首轮记录 [SYNTH_A_Y2_ONLY]', {
        authorAccountId: '1874000000000000042',
      }),
      makePost('6000002024', '2024-01-01', '网页被动收录补充记录 [SYNTH_A_Y2_PASSIVE]', {
        authorAccountId: '1874000000000000042',
        source: 'web_passive',
      }),
    ];

    const buildHostPort = (actorId: string): RecallWorkbenchProps['port'] => ({
      partitions: async () => [
        {
          partitionId: ledger.partitionId,
          authorityEpoch: ledger.authorityEpoch,
          displayHandle: ledger.displayHandle,
          stableAccountId: ledger.stableAccountId,
          mode: ledger.mode,
          canManage: true,
          canImport: true,
          canNotify: true,
        },
      ],
      run: async request => {
        expect(isRecallRequest(request)).toBe(true);
        const result = runRecallCommand({
          request,
          ledger,
          posts: storedPosts,
          context: {
            nowMs: fixedNowMs,
            timeZone: 'Asia/Shanghai',
            canManage: true,
            canImport: true,
            canNotify: true,
            actorId,
            authRev: 1,
          },
        });
        if (result.state) {
          ledger = { ...ledger, recall: result.state };
        }
        return result.reply;
      },
      grant: async () => true,
      requestPermission: async () => false,
    });

    // 1. Mount Extension Workbench instance -> select @mori -> hide 5000002024 -> undo -> hide again
    const extMount = await mountWorkbench(buildHostPort('ext-workbench'));
    await act(async () => {
      extMount.container.querySelector<HTMLButtonElement>('[data-testid="recall-partition"]')!.click();
    });
    await flushUi();

    await act(async () => {
      extMount.container
        .querySelector<HTMLElement>('[data-post-id="5000002024"] [data-testid="recall-hide"]')!
        .click();
    });
    await flushUi();

    // Undo ('撤销')
    const undoBtn = Array.from(extMount.container.querySelectorAll('button')).find(
      b => b.textContent === '撤销',
    )!;
    await act(async () => {
      undoBtn.click();
    });
    await flushUi();

    // Hide 5000002024 again
    await act(async () => {
      extMount.container
        .querySelector<HTMLElement>('[data-post-id="5000002024"] [data-testid="recall-hide"]')!
        .click();
    });
    await flushUi();
    expect(ledger.recall?.hiddenPostIds).toEqual(['5000002024']);

    await act(async () => {
      extMount.root.unmount();
    });
    activeRoots = activeRoots.filter(r => r !== extMount.root);

    // 2. Migrate ledger (carrying all extension recall receipts!) to Desktop SHARED_SQLITE
    ledger = {
      ...ledger,
      mode: 'SHARED_SQLITE',
      authorityEpoch: 2,
    };

    // 3. Mount fresh Desktop Workbench instance wrapped inside host <main> landmark
    const hostMain = document.createElement('main');
    document.body.append(hostMain);
    const deskRoot = createRoot(hostMain);
    activeRoots.push(deskRoot);
    await act(async () => {
      deskRoot.render(<RecallWorkbench port={buildHostPort('desktop:workbench')} />);
    });
    await flushUi();

    // Exactly ONE <main> landmark in document (hostMain), zero nested <main>, zero engineering jargon
    expect(document.querySelectorAll('main')).toHaveLength(1);

    await act(async () => {
      hostMain.querySelector<HTMLButtonElement>('[data-testid="recall-partition"]')!.click();
    });
    await flushUi();
    expect(document.querySelectorAll('main')).toHaveLength(1);
    expect(hostMain.querySelector('section[aria-label="那年今日回顾内容"]')).not.toBeNull();
    expect(hostMain.textContent).not.toMatch(/分区|epoch|子范围/i);

    // Open Settings -> Manage Hidden Content -> Expand -> Restore 5000002024 on Desktop
    await act(async () => {
      Array.from(hostMain.querySelectorAll('button'))
        .find(b => b.textContent === '回顾设置')!
        .click();
    });
    await flushUi();
    await act(async () => {
      hostMain.querySelector<HTMLButtonElement>('[data-testid="recall-hidden"]')!.click();
    });
    await flushUi();
    expect(hostMain.querySelector('section[aria-label="已隐藏的回顾内容"]')).not.toBeNull();

    await act(async () => {
      Array.from(hostMain.querySelectorAll('button'))
        .find(b => b.textContent === '展开详情')!
        .click();
    });
    await flushUi();

    await act(async () => {
      hostMain.querySelector<HTMLButtonElement>('[data-testid="recall-restore"]')!.click();
    });
    await flushUi();

    expect(hostMain.querySelector('[role="alert"]')).toBeNull();
    expect(hostMain.textContent).not.toContain('INVALID_INPUT');
    expect(hostMain.textContent).toContain('当前没有已隐藏的帖子或跳过的日期');
    expect(ledger.recall?.hiddenPostIds).toEqual([]);
  });

  it('reuses original UUID & expectedRev on retry after committed-but-timed-out mutation, while rotating fresh UUIDs across multi-window, reopen, and next-day seen', async () => {
    let currentNowMs = Date.parse('2026-12-31T02:00:00Z'); // 2026-12-31 Asia/Shanghai
    let ledger: AuthorityLedgerRecord = {
      partitionId: 'part_01mori',
      displayHandle: 'mori',
      displayName: 'Mori',
      stableAccountId: '10001',
      mode: 'EXT_IDB',
      authorityEpoch: 1,
      activeMigrationId: null,
      migrationPhase: 'IDLE',
      footprintState: 'off',
      dailyDigestEnabled: true,
      clearEpoch: 0,
      footprintMutationRev: 0,
      updatedAtMs: currentNowMs,
    };
    const storedPosts: StoredTimelineRecord[] = [
      makePost('9101', '2025-12-31', '首日第一条跨年往事'),
      makePost('9102', '2023-12-31', '首日第二条跨年往事'),
      makePost('9201', '2025-01-01', '次日元旦跨年往事'),
    ];

    let dropNextHideReplyAfterCommit = false;
    const observedUpdates: { windowLabel: string; action: string; mutationId: string; expectedRev: number }[] = [];

    const makeWindowPort = (windowLabel: string): RecallWorkbenchProps['port'] => ({
      partitions: async () => [makePartition({ authorityEpoch: ledger.authorityEpoch })],
      run: async request => {
        expect(isRecallRequest(request)).toBe(true);
        if (request.op === 'update') {
          observedUpdates.push({
            windowLabel,
            action: request.action ?? '',
            mutationId: request.mutationId ?? '',
            expectedRev: request.expectedRev ?? -1,
          });
        }
        const result = runRecallCommand({
          request,
          ledger,
          posts: storedPosts,
          context: {
            nowMs: currentNowMs,
            timeZone: 'Asia/Shanghai',
            canManage: true,
            canImport: true,
            canNotify: true,
            actorId: 'ext-workbench',
            authRev: 1,
          },
        });
        if (result.state) {
          ledger = { ...ledger, recall: result.state };
        }
        if (request.op === 'update' && request.action === 'hidePost' && dropNextHideReplyAfterCommit) {
          dropNextHideReplyAfterCommit = false;
          // Simulate transport timeout AFTER server committed receipt and bumped recallRev
          return { ok: false, error: 'TIMEOUT_UNCONFIRMED', code: 'TIMEOUT_UNCONFIRMED' };
        }
        return result.reply;
      },
      grant: async () => true,
      requestPermission: async () => false,
    });

    // 1. Mount Window 1 & Window 2 concurrently
    const win1 = await mountWorkbench(makeWindowPort('win1'));
    const win2 = await mountWorkbench(makeWindowPort('win2'));

    await act(async () => {
      win1.container.querySelector<HTMLButtonElement>('[data-testid="recall-partition"]')!.click();
    });
    await flushUi();
    await act(async () => {
      win2.container.querySelector<HTMLButtonElement>('[data-testid="recall-partition"]')!.click();
    });
    await flushUi();

    // 2. Window 1 triggers hidePost on 9101 -> server commits, reply lost (`TIMEOUT_UNCONFIRMED`)
    dropNextHideReplyAfterCommit = true;
    await act(async () => {
      win1.container
        .querySelector<HTMLElement>('[data-post-id="9101"] [data-testid="recall-hide"]')!
        .click();
    });
    await flushUi();
    expect(win1.container.textContent).toContain('状态待核对');
    expect(ledger.recall?.hiddenPostIds).toEqual(['9101']);

    // 3. Click "重新核对" in Window 1 -> MUST reuse exact original mutationId & expectedRev for idempotent receipt replay!
    const recheckBtn = Array.from(win1.container.querySelectorAll('button')).find(
      b => b.textContent === '重新核对',
    )!;
    await act(async () => {
      recheckBtn.click();
    });
    await flushUi();

    const win1Hides = observedUpdates.filter(u => u.windowLabel === 'win1' && u.action === 'hidePost');
    expect(win1Hides).toHaveLength(2);
    expect(win1Hides[1]?.mutationId).toBe(win1Hides[0]?.mutationId);
    expect(win1Hides[1]?.expectedRev).toBe(win1Hides[0]?.expectedRev);
    expect(win1.container.querySelector('[role="alert"]')).toBeNull();
    expect(win1.container.textContent).toContain('已从回顾中隐藏，原帖仍保留');

    // Undo in Window 1 gets a distinct UUID
    const undoBtn = Array.from(win1.container.querySelectorAll('button')).find(
      b => b.textContent === '撤销',
    )!;
    await act(async () => {
      undoBtn.click();
    });
    await flushUi();

    // Window 2 refreshes and hides 9102 -> distinct UUID, zero collision with Window 1
    await act(async () => {
      const allBtn = Array.from(win2.container.querySelectorAll('button')).find(b =>
        b.textContent?.includes('全部'),
      )!;
      allBtn.click();
    });
    await flushUi();
    await act(async () => {
      win2.container
        .querySelector<HTMLElement>('[data-post-id="9102"] [data-testid="recall-hide"]')!
        .click();
    });
    await flushUi();
    expect(win2.container.querySelector('[role="alert"]')).toBeNull();

    // Close Window 1 & Window 2, reopen Window 3 -> hide 9101 again -> brand-new UUID, zero collision with closed windows
    await act(async () => {
      win1.root.unmount();
      win2.root.unmount();
    });
    activeRoots = activeRoots.filter(r => r !== win1.root && r !== win2.root);

    const win3 = await mountWorkbench(makeWindowPort('win3-reopen'));
    await act(async () => {
      win3.container.querySelector<HTMLButtonElement>('[data-testid="recall-partition"]')!.click();
    });
    await flushUi();
    await act(async () => {
      win3.container
        .querySelector<HTMLElement>('[data-post-id="9101"] [data-testid="recall-hide"]')!
        .click();
    });
    await flushUi();
    expect(win3.container.querySelector('[role="alert"]')).toBeNull();
    expect(ledger.recall?.hiddenPostIds).toEqual(['9101', '9102']);

    // Advance to next civil day (2027-01-01) and open Window 4 -> next-day first `seen` gets a fresh UUID
    await act(async () => {
      win3.root.unmount();
    });
    activeRoots = activeRoots.filter(r => r !== win3.root);

    currentNowMs = Date.parse('2027-01-01T02:00:00Z');
    const win4 = await mountWorkbench(makeWindowPort('win4-next-day'));
    await act(async () => {
      win4.container.querySelector<HTMLButtonElement>('[data-testid="recall-partition"]')!.click();
    });
    await flushUi();
    expect(ledger.recall?.lastSeenDate).toBe('2027-01-01');

    // Every distinct intent (excluding the intentional 1 retry of win1Hides[0]) must have a unique UUID
    const distinctIntentIds = [
      ...observedUpdates.filter((_, idx) => idx !== observedUpdates.indexOf(win1Hides[1]!)).map(u => u.mutationId),
    ];
    expect(new Set(distinctIntentIds).size).toBe(distinctIntentIds.length);
  });

  it('passes explicit serially-updated expectedRev on every import batch and reuses batch UUID + expectedRev when retrying mid-stream interruption', async () => {
    useArchiveFixtureClock();
    const fixedNowMs = Date.parse('2026-12-31T02:00:00Z');
    let ledger: AuthorityLedgerRecord = {
      partitionId: 'part_01mori',
      displayHandle: 'mori',
      displayName: 'Mori',
      stableAccountId: '88001',
      mode: 'EXT_IDB',
      authorityEpoch: 1,
      activeMigrationId: null,
      migrationPhase: 'IDLE',
      footprintState: 'off',
      dailyDigestEnabled: true,
      clearEpoch: 0,
      footprintMutationRev: 0,
      updatedAtMs: fixedNowMs,
      recall: {
        ownerAccountId: '88001',
        recallRev: 4,
        enabled: true,
        timelineEnabled: true,
        passiveEnabled: true,
        hiddenPostIds: [],
        mutedMonthDays: [],
        lastSeenDate: '2026-12-31',
        dismissal: null,
        occupiedDay: null,
        receipts: [],
      },
    };
    let storedPosts: StoredTimelineRecord[] = [];
    let dropSecondBatchReplyAfterCommit = true;
    const importLog: { batchLen: number; expectedRev: number | undefined; mutationId: string | undefined }[] = [];

    const port: RecallWorkbenchProps['port'] = {
      partitions: async () => [
        makePartition({
          stableAccountId: '88001',
          authorityEpoch: ledger.authorityEpoch,
        }),
      ],
      run: async request => {
        expect(isRecallRequest(request)).toBe(true);
        if (request.op === 'import') {
          importLog.push({
            batchLen: request.posts?.length ?? 0,
            expectedRev: request.expectedRev,
            mutationId: request.mutationId,
          });
        }
        const result = runRecallCommand({
          request,
          ledger,
          posts: storedPosts,
          context: {
            nowMs: fixedNowMs,
            timeZone: 'Asia/Shanghai',
            canManage: true,
            canImport: true,
            canNotify: true,
            actorId: 'ext-workbench',
            authRev: 1,
          },
        });
        if (result.upserts) {
          const byId = new Map(storedPosts.map(p => [p.postId, p]));
          for (const u of result.upserts) byId.set(u.postId, u);
          storedPosts = [...byId.values()];
        }
        if (result.state) {
          ledger = { ...ledger, recall: result.state };
        }
        // Drop reply AFTER committing batch #2 (the second 200-post chunk) on first run
        if (request.op === 'import' && importLog.length === 2 && dropSecondBatchReplyAfterCommit) {
          dropSecondBatchReplyAfterCommit = false;
          return { ok: false, error: 'TIMEOUT_UNCONFIRMED', code: 'TIMEOUT_UNCONFIRMED' };
        }
        return result.reply;
      },
      grant: async () => true,
      requestPermission: async () => false,
    };

    const { container } = await mountWorkbench(port);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="recall-partition"]')!.click();
    });
    await flushUi();

    // Build 405 synthetic tweets -> splits into 3 serial batches (200, 200, 5)
    const rawTweets = Array.from({ length: 405 }, (_, i) => ({
      tweet: {
        id_str: String(700000 + i),
        created_at: 'Wed Dec 31 09:00:00 +0800 2025',
        full_text: `多批串行版本推进与中断重试样本 #${i}`,
        entities: { urls: [] },
      },
    }));
    const accountFile = new File(
      [
        'window.YTD.account.part0 = [{"account":{"accountId":"88001","username":"mori","accountDisplayName":"Mori"}}];',
      ],
      'account.js',
      { type: 'application/javascript' },
    );
    const tweetsFile = new File(
      [`window.YTD.tweets.part0 = ${JSON.stringify(rawTweets)};`],
      'tweets.js',
      { type: 'application/javascript' },
    );

    const fileInput = container.querySelector<HTMLInputElement>('[data-testid="recall-files"]')!;
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [accountFile, tweetsFile],
    });
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flushUi();

    expect(container.textContent).toContain('将分 3 批安全合入本机');

    // First import click: Batch 0 (expectedRev=4 -> rev 5) succeeds; Batch 1 (expectedRev=5 -> rev 6) commits then times out; Batch 2 not yet sent
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="recall-import"]')!.click();
    });
    await flushUi();

    expect(importLog).toHaveLength(2);
    expect(importLog[0]?.batchLen).toBe(200);
    expect(importLog[0]?.expectedRev).toBe(4);
    expect(importLog[1]?.batchLen).toBe(200);
    expect(importLog[1]?.expectedRev).toBe(5);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('第 2/3 批导入中止');

    // Second import click (retry): resumes at Batch 1 reusing exact mutationId & expectedRev=5 (idempotent receipt replay -> rev 6), then sends Batch 2 with expectedRev=6 -> rev 7!
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="recall-import"]')!.click();
    });
    await flushUi();

    expect(importLog).toHaveLength(4);
    expect(importLog[2]?.batchLen).toBe(200);
    expect(importLog[2]?.mutationId).toBe(importLog[1]?.mutationId);
    expect(importLog[2]?.expectedRev).toBe(5);
    expect(importLog[3]?.batchLen).toBe(5);
    expect(importLog[3]?.expectedRev).toBe(6);
    expect(importLog[3]?.mutationId).not.toBe(importLog[0]?.mutationId);
    expect(importLog[3]?.mutationId).not.toBe(importLog[1]?.mutationId);

    expect(storedPosts).toHaveLength(405);
    expect(ledger.recall?.recallRev).toBe(7);
    expect(container.querySelector('[data-testid="recall-import"]')).toBeNull();
  });

  it('prevents suspended cross-account hidden detail reply from leaking into another account, enforces live permission/querySeq guards, and wipes content immediately on refresh failure', async () => {
    const { localDate: liveLocalDate } = useArchiveFixtureClock();
    const liveMonthDay = liveLocalDate.slice(5);

    const partA = makePartition({
      partitionId: 'part_01mori',
      displayHandle: 'mori',
      stableAccountId: '10001',
    });
    const partB = makePartition({
      partitionId: 'part_02alice',
      displayHandle: 'alice',
      stableAccountId: '20002',
    });

    const aHidden1 = makePost('a_hidden_1', `2025-${liveMonthDay}`, '[ACCOUNT_A_RESTORING_POST]');
    const aHidden2 = makePost('a_hidden_2', `2024-${liveMonthDay}`, '[ACCOUNT_A_REMAINING_SECRET]');
    const bHidden1 = makePost('b_hidden_1', `2023-${liveMonthDay}`, '[ACCOUNT_B_OWN_HIDDEN]', {
      partitionId: 'part_02alice',
      authorHandle: 'alice',
      authorAccountId: '20002',
    });
    const bVisible1 = makePost('b_visible_1', `2025-${liveMonthDay}`, '[ACCOUNT_B_VISIBLE_RECALL]', {
      partitionId: 'part_02alice',
      authorHandle: 'alice',
      authorAccountId: '20002',
    });

    let aRestoredFirst = false;
    let suspendNextAccountADetail = false;
    let suspendedADetailSeq = 0;
    let resolveSuspendedADetail: ((reply: RecallReplySuccess) => void) | null = null;
    let failHiddenRefresh = false;
    let failListRefresh = false;
    const listeners = new Set<() => void>();

    const port: RecallWorkbenchProps['port'] = {
      partitions: async () => [partA, partB],
      run: async req => {
        expect(isRecallRequest(req)).toBe(true);

        if (req.partitionId === 'part_01mori') {
          if (req.op === 'update' && req.action === 'showPost' && req.postId === 'a_hidden_1') {
            aRestoredFirst = true;
            suspendNextAccountADetail = true;
            return makeSuccessReply(req, { localDate: liveLocalDate, recallRev: 2 });
          }
          if (req.op === 'hidden') {
            if (!req.monthDay) {
              const count = aRestoredFirst ? 1 : 2;
              return makeSuccessReply(req, {
                localDate: liveLocalDate,
                recallRev: aRestoredFirst ? 2 : 1,
                hiddenDates: [{ monthDay: liveMonthDay, count, muted: false }],
              });
            }
            if (suspendNextAccountADetail) {
              suspendNextAccountADetail = false;
              suspendedADetailSeq = req.querySeq;
              return await new Promise<RecallReplySuccess>(resolve => {
                resolveSuspendedADetail = resolve;
              });
            }
            return makeSuccessReply(req, {
              localDate: liveLocalDate,
              recallRev: 1,
              items: [aHidden1, aHidden2],
              nextCursor: null,
            });
          }
          return makeSuccessReply(req, {
            localDate: liveLocalDate,
            seen: true,
            hasHistory: true,
            yearCount: 0,
            totalCount: 0,
            items: [],
          });
        }

        // Account B (`part_02alice`)
        if (req.op === 'hidden') {
          if (failHiddenRefresh) {
            return { ok: false, error: 'CORE_UNAVAILABLE', code: 'CORE_UNAVAILABLE' };
          }
          if (!req.monthDay) {
            return makeSuccessReply(req, {
              localDate: liveLocalDate,
              ownerAccountId: '20002',
              hiddenDates: [{ monthDay: liveMonthDay, count: 1, muted: false }],
            });
          }
          return makeSuccessReply(req, {
            localDate: liveLocalDate,
            ownerAccountId: '20002',
            items: [bHidden1],
            nextCursor: null,
          });
        }
        if (req.op === 'list' && failListRefresh) {
          return { ok: false, error: 'CORE_UNAVAILABLE', code: 'CORE_UNAVAILABLE' };
        }
        return makeSuccessReply(req, {
          localDate: liveLocalDate,
          ownerAccountId: '20002',
          seen: true,
          yearCount: 1,
          totalCount: 1,
          years: [{ year: 2025, count: 1 }],
          items: [bVisible1],
        });
      },
      grant: async () => true,
      requestPermission: async () => false,
      subscribe: fn => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };

    const { container } = await mountWorkbench(port);

    // 1. Select Account A (@mori) -> enter Hidden Manager -> expand 12-31 -> see both A posts
    await act(async () => {
      container.querySelectorAll<HTMLButtonElement>('[data-testid="recall-partition"]')[0]!.click();
    });
    await flushUi();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="recall-hidden"]')!.click();
    });
    await flushUi();

    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(b => b.textContent === '展开详情')!
        .click();
    });
    await flushUi();
    expect(container.textContent).toContain('[ACCOUNT_A_RESTORING_POST]');
    expect(container.textContent).toContain('[ACCOUNT_A_REMAINING_SECRET]');

    // 2. Click restore on A's first post -> post-restore `op: 'hidden', monthDay: '12-31'` suspends in flight
    await act(async () => {
      container.querySelectorAll<HTMLButtonElement>('[data-testid="recall-restore"]')[0]!.click();
    });
    await flushUi();
    expect(resolveSuspendedADetail).not.toBeNull();

    // 3. Switch to Account B (@alice) -> open Hidden Manager -> expand same monthDay '12-31'
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(b => b.textContent === '切换账号')!
        .click();
    });
    await flushUi();

    await act(async () => {
      container.querySelectorAll<HTMLButtonElement>('[data-testid="recall-partition"]')[1]!.click();
    });
    await flushUi();
    expect(container.textContent).toContain('[ACCOUNT_B_VISIBLE_RECALL]');

    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(b => b.textContent === '回顾设置')!
        .click();
    });
    await flushUi();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="recall-hidden"]')!.click();
    });
    await flushUi();
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(b => b.textContent === '展开详情')!
        .click();
    });
    await flushUi();
    expect(container.textContent).toContain('[ACCOUNT_B_OWN_HIDDEN]');

    // 4. Release Account A's suspended hidden-day detail response while Account B is viewing the same monthDay
    await act(async () => {
      resolveSuspendedADetail!({
        ok: true,
        partitionId: 'part_01mori',
        authorityEpoch: 3,
        querySeq: suspendedADetailSeq,
        recallRev: 2,
        localDate: liveLocalDate,
        enabled: true,
        timelineEnabled: true,
        passiveEnabled: true,
        ownerAccountId: '10001',
        seen: true,
        dismissed: false,
        muted: false,
        hasHistory: true,
        yearCount: 0,
        totalCount: 0,
        years: [],
        items: [aHidden2],
        nextCursor: null,
      });
    });
    await flushUi();

    // Account A's remaining hidden post MUST NEVER land in Account B!
    expect(container.textContent).not.toContain('[ACCOUNT_A_REMAINING_SECRET]');
    expect(container.textContent).toContain('[ACCOUNT_B_OWN_HIDDEN]');

    // 5. Refresh failure in Hidden Manager MUST immediately wipe stale hidden items & dates
    failHiddenRefresh = true;
    await act(async () => {
      for (const fn of listeners) fn();
    });
    await flushUi();
    expect(container.textContent).not.toContain('[ACCOUNT_B_OWN_HIDDEN]');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('桌面服务不可用');

    // 6. Recover, return to Recall List, then fail Recall List refresh -> MUST immediately wipe visible recall prose
    failHiddenRefresh = false;
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(b => b.textContent === '‹ 返回那年今日')!
        .click();
    });
    await flushUi();
    expect(container.textContent).toContain('[ACCOUNT_B_VISIBLE_RECALL]');

    failListRefresh = true;
    await act(async () => {
      for (const fn of listeners) fn();
    });
    await flushUi();
    expect(container.textContent).not.toContain('[ACCOUNT_B_VISIBLE_RECALL]');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('桌面服务不可用');
  });

  it('continues past 10 pages without dropping nextCursor tail in both Month View and Hidden Day Detail', async () => {
    const TOTAL_PAGES = 14;
    const monthQuerySeqs = new Set<number>();
    const hiddenDetailQuerySeqs = new Set<number>();

    const port: RecallWorkbenchProps['port'] = {
      partitions: async () => [makePartition()],
      run: async req => {
        expect(isRecallRequest(req)).toBe(true);
        if (req.op === 'month') {
          monthQuerySeqs.add(req.querySeq);
          const pageIdx = req.cursor ? Number(req.cursor.replace('m-page-', '')) : 0;
          const post = makePost(
            `8100${String(pageIdx).padStart(2, '0')}`,
            `2025-12-${String((pageIdx % 28) + 1).padStart(2, '0')}`,
            `[MONTH_PAGE_${pageIdx + 1}_RECORD]`,
          );
          return makeSuccessReply(req, {
            month: '2025-12',
            items: [post],
            nextCursor: pageIdx + 1 < TOTAL_PAGES ? `m-page-${pageIdx + 1}` : null,
          });
        }
        if (req.op === 'hidden') {
          if (!req.monthDay) {
            return makeSuccessReply(req, {
              hiddenDates: [{ monthDay: '12-31', count: TOTAL_PAGES, muted: false }],
            });
          }
          hiddenDetailQuerySeqs.add(req.querySeq);
          const pageIdx = req.cursor ? Number(req.cursor.replace('h-page-', '')) : 0;
          const post = makePost(
            `8200${String(pageIdx).padStart(2, '0')}`,
            `${2025 - pageIdx}-12-31`,
            `[HIDDEN_PAGE_${pageIdx + 1}_RECORD]`,
          );
          return makeSuccessReply(req, {
            items: [post],
            nextCursor: pageIdx + 1 < TOTAL_PAGES ? `h-page-${pageIdx + 1}` : null,
          });
        }
        return makeSuccessReply(req, {
          seen: true,
          hasHistory: true,
          yearCount: 0,
          totalCount: 0,
          items: [],
        });
      },
      grant: async () => true,
      requestPermission: async () => false,
    };

    const { container } = await mountWorkbench(port);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="recall-partition"]')!.click();
    });
    await flushUi();

    // 1. Open Month View -> all 14 pages (> 10) load with one bound querySeq and zero dropped tail
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(b => b.textContent === '返回当月')!
        .click();
    });
    await flushUi();

    expect(monthQuerySeqs.size).toBe(1);
    expect(container.textContent).toContain('[MONTH_PAGE_1_RECORD]');
    expect(container.textContent).toContain('[MONTH_PAGE_11_RECORD]');
    expect(container.textContent).toContain('[MONTH_PAGE_14_RECORD]');

    // 2. Return and enter Hidden Manager -> expand 12-31 -> all 14 pages (> 10) load with one bound querySeq
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(b => b.textContent === '那年今日')!
        .click();
    });
    await flushUi();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="recall-hidden"]')!.click();
    });
    await flushUi();

    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(b => b.textContent === '展开详情')!
        .click();
    });
    await flushUi();

    expect(hiddenDetailQuerySeqs.size).toBe(1);
    expect(container.textContent).toContain('[HIDDEN_PAGE_1_RECORD]');
    expect(container.textContent).toContain('[HIDDEN_PAGE_11_RECORD]');
    expect(container.textContent).toContain('[HIDDEN_PAGE_14_RECORD]');
  });

  it('handles 525 same-day posts: immediate Load More after import without resetting page 1, full 525-item Month View from item #514, and deep-page return preserving anchor & page 27 continuation', async () => {
    useArchiveFixtureClock();
    const fixedNowMs = Date.parse('2026-12-31T02:00:00Z'); // 2026-12-31 Asia/Shanghai
    let ledger: AuthorityLedgerRecord = {
      partitionId: 'part_01mori',
      displayHandle: 'mori',
      displayName: 'Mori',
      stableAccountId: '88001',
      mode: 'EXT_IDB',
      authorityEpoch: 1,
      activeMigrationId: null,
      migrationPhase: 'IDLE',
      footprintState: 'off',
      dailyDigestEnabled: true,
      clearEpoch: 0,
      footprintMutationRev: 0,
      updatedAtMs: fixedNowMs,
    };
    let storedPosts: StoredTimelineRecord[] = [];
    const monthRequests: RecallRequest[] = [];

    const port: RecallWorkbenchProps['port'] = {
      partitions: async () => [
        makePartition({
          stableAccountId: '88001',
          authorityEpoch: ledger.authorityEpoch,
        }),
      ],
      run: async request => {
        expect(isRecallRequest(request)).toBe(true);
        if (request.op === 'month') {
          monthRequests.push(request);
        }
        const result = runRecallCommand({
          request,
          ledger,
          posts: storedPosts,
          context: {
            nowMs: fixedNowMs,
            timeZone: 'Asia/Shanghai',
            canManage: true,
            canImport: true,
            canNotify: true,
            actorId: 'ext-workbench',
            authRev: 1,
          },
        });
        if (result.upserts) {
          const byId = new Map(storedPosts.map(p => [p.postId, p]));
          for (const u of result.upserts) byId.set(u.postId, u);
          storedPosts = [...byId.values()];
        }
        if (result.state) {
          ledger = { ...ledger, recall: result.state };
        }
        return result.reply;
      },
      grant: async () => true,
      requestPermission: async () => false,
    };

    const { container } = await mountWorkbench(port);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="recall-partition"]')!.click();
    });
    await flushUi();

    // Import 525 same-day posts on 2025-12-31 with strictly increasing Twitter archive timestamps (#1..#525)
    const rawTweets = Array.from({ length: 525 }, (_, i) => {
      const idx1 = i + 1;
      const hh = String(Math.floor(i / 60)).padStart(2, '0');
      const mm = String(i % 60).padStart(2, '0');
      return {
        tweet: {
          id_str: String(900000 + idx1),
          created_at: `Wed Dec 31 ${hh}:${mm}:00 +0800 2025`,
          full_text: `同日525条压测样本 #${idx1} [SYNTH_525_${idx1}]`,
          entities: { urls: [] },
        },
      };
    });

    const accountFile = new File(
      [
        'window.YTD.account.part0 = [{"account":{"accountId":"88001","username":"mori","accountDisplayName":"Mori"}}];',
      ],
      'account.js',
      { type: 'application/javascript' },
    );
    const tweetsFile = new File(
      [`window.YTD.tweets.part0 = ${JSON.stringify(rawTweets)};`],
      'tweets.js',
      { type: 'application/javascript' },
    );

    const fileInput = container.querySelector<HTMLInputElement>('[data-testid="recall-files"]')!;
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [accountFile, tweetsFile],
    });
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flushUi();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="recall-import"]')!.click();
    });
    await flushUi();

    // 1. Right after import finishes, Page 1 (20 items) is rendered and `seen` is ALREADY committed:
    // immediately clicking "加载更多" MUST append Page 2 (40 items) without resetting back to Page 1!
    expect(container.querySelectorAll('[data-testid="recall-list"] [data-post-id]')).toHaveLength(20);
    const firstLoadMore = Array.from(container.querySelectorAll('button')).find(
      b => b.textContent === '加载更多',
    )!;
    expect(firstLoadMore.disabled).toBe(false);
    await act(async () => {
      firstLoadMore.click();
    });
    await flushUi();
    expect(container.querySelectorAll('[data-testid="recall-list"] [data-post-id]')).toHaveLength(40);

    // 2. Paginate to Page 26 (520 items loaded, including item #514 `900514`, leaving Page 27 with #521..#525)
    for (let page = 3; page <= 26; page += 1) {
      const btn = Array.from(container.querySelectorAll('button')).find(
        b => b.textContent === '加载更多',
      )!;
      await act(async () => {
        btn.click();
      });
      await flushUi();
    }
    expect(container.querySelectorAll('[data-testid="recall-list"] [data-post-id]')).toHaveLength(520);

    const scroller = container.querySelector<HTMLElement>('.xh-recall-scroll')!;
    scroller.scrollTop = 640;

    // 3. Click "查看当月" on item #514 (`900514`) -> Month View MUST load ALL 525 posts (NOT 37!)
    const targetPostId = '900514';
    const card514 = container.querySelector<HTMLElement>(`[data-post-id="${targetPostId}"]`)!;
    const jumpBtn514 = Array.from(card514.querySelectorAll('button')).find(
      b => b.textContent === '查看当月',
    )!;
    await act(async () => {
      jumpBtn514.click();
    });
    await flushUi();

    expect(monthRequests.length).toBe(11);
    expect(monthRequests.every(r => r.postId === undefined)).toBe(true);
    expect(container.querySelectorAll('[data-month-anchor^="post:"]')).toHaveLength(525);
    expect(container.textContent).toContain('[SYNTH_525_1]');
    expect(container.textContent).toContain('[SYNTH_525_514]');
    expect(container.textContent).toContain('[SYNTH_525_525]');
    expect(
      container.querySelector(`[data-post-id="${targetPostId}"]`)?.getAttribute('aria-current'),
    ).toBe('true');

    // 4. Return to Recall View (`‹ 返回那年今日`) -> restores all 520 items (Pages 1..26), zero false disappeared banner,
    // restores focus & scrollTop to #514, AND preserves `nextCursor` continuation for Page 27 (#521..#525)!
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find(b => b.textContent === '‹ 返回那年今日')!
        .click();
    });
    await flushUi();

    expect(container.textContent).not.toContain('这条记录已不可用');
    expect(container.querySelectorAll('[data-testid="recall-list"] [data-post-id]')).toHaveLength(520);
    expect(scroller.scrollTop).toBe(640);

    const restoredCard514 = container.querySelector<HTMLElement>(`[data-post-id="${targetPostId}"]`)!;
    const restoredJumpBtn514 = Array.from(restoredCard514.querySelectorAll('button')).find(
      b => b.textContent === '查看当月',
    )!;
    expect(document.activeElement).toBe(restoredJumpBtn514);

    // Click "加载更多" for Page 27 -> loads remaining 5 tail posts (#521..#525) cleanly!
    const page27Btn = Array.from(container.querySelectorAll('button')).find(
      b => b.textContent === '加载更多',
    );
    expect(page27Btn).toBeDefined();
    await act(async () => {
      page27Btn!.click();
    });
    await flushUi();

    expect(container.querySelectorAll('[data-testid="recall-list"] [data-post-id]')).toHaveLength(525);
    expect(container.textContent).toContain('[SYNTH_525_525]');
    expect(
      Array.from(container.querySelectorAll('button')).find(b => b.textContent === '加载更多'),
    ).toBeUndefined();
  });
});
