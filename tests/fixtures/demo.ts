import type { PartitionSummary, ExternalLink, SyntheticKnowledgeRecord } from '@xh/contracts';

// ============================================================================
// Phase 1 Watermarked Synthetic Dataset (30 fictional developer records)
// ============================================================================

const DAY_MS = 24 * 60 * 60 * 1000;
export const SYNTHETIC_BASE_NOW_MS = Date.UTC(2026, 11, 26, 1, 0, 0);

export const PHASE1_SYNTHETIC_PARTITIONS: readonly PartitionSummary[] = [
  {
    partitionId: 'part_01mori',
    displayHandle: 'mori',
    displayName: 'Mori · 个人开发分区（样本）',
    footprintState: 'active',
    dailyDigestEnabled: true,
  },
  {
    partitionId: 'part_02work',
    displayHandle: 'mori_work',
    displayName: 'Mori Work · 团队工作分区（样本）',
    footprintState: 'off',
    dailyDigestEnabled: true,
  },
];

const MORI_SEEDS: Array<{
  id: string;
  author: string;
  name: string;
  date: string;
  text: string;
  isExcerpt?: boolean;
  code?: string;
  links: ExternalLink[];
  bmStatus?: 'unread' | 'read' | 'archived';
  bmSaved?: string;
  hasImg?: boolean;
  selfMonth?: string;
  fpDaysAgo?: number;
}> = [
  {
    id: '900101',
    author: 'linmo_dev',
    name: '林默',
    date: '2026-12-25',
    text: 'Electron 打包 macOS 菜单栏应用时记得把 RunAsNode Fuse 关掉，避免签名二进制被借壳提权，官方 Fuses 清单写得很清楚。',
    code: 'await flipFuses(electronBinaryPath, { version: FuseVersion.V1, [FuseV1Options.RunAsNode]: false });',
    links: [{ url: 'https://github.com/electron/fuses', label: 'github.com/electron/fuses' }],
    bmStatus: 'unread',
    bmSaved: '2026-12-25',
    hasImg: true,
    fpDaysAgo: 1,
  },
  {
    id: '900102',
    author: 'mori',
    name: 'Mori',
    date: '2025-06-16',
    text: '去年六月把本地 SQLite 全文搜索迁到了 Node 22 内置的 node:sqlite DatabaseSync，放到 worker_threads 里跑 WAL 模式完全零 C++ 编译依赖。',
    code: "import { DatabaseSync } from 'node:sqlite';\nconst db = new DatabaseSync('core.sqlite');\ndb.exec('PRAGMA journal_mode = WAL;');",
    links: [{ url: 'https://github.com/nodejs/node', label: 'github.com/nodejs/node' }],
    bmStatus: 'read',
    bmSaved: '2025-06-16',
    selfMonth: '2025-06',
  },
  {
    id: '900103',
    author: 'perf_weekly',
    name: '前端性能周刊',
    date: '2026-12-24',
    text: '对比了 WXT 和原生 Vite 构建 Chrome MV3 扩展的热更新策略，这两套脚手架模板在隔离世界注入上各有取舍。',
    links: [
      { url: 'https://github.com/wxt-dev/wxt', label: 'github.com/wxt-dev/wxt' },
      { url: 'https://github.com/vitejs/vite', label: 'github.com/vitejs/vite' },
    ],
    bmStatus: 'unread',
    bmSaved: '2026-12-24',
    hasImg: true,
  },
  {
    id: '900104',
    author: 'ui_craft',
    name: '青岚设计笔记',
    date: '2026-12-23',
    text: '长帖折叠测试：为什么桌面跨应用搜索浮窗在遇到短链或未展开的折叠长文时，回车键绝对不能盲目打开浏览器跳走……',
    isExcerpt: true,
    links: [{ url: 'https://t.co/xh_demo_short_04', label: 't.co/xh_demo_short_04', isShortLink: true }],
    bmStatus: 'unread',
    bmSaved: '2026-12-23',
  },
  {
    id: '900105',
    author: 'zustand_tips',
    name: 'React 状态精简指南',
    date: '2026-12-22',
    text: '跨窗口共享同一个 Preferences 视图骨架时，把存储与 IPC 抽成窄 Adapter 注入，比塞进全局单例 Store 干净太多。',
    links: [{ url: 'https://github.com/pmndrs/zustand', label: 'github.com/pmndrs/zustand' }],
    fpDaysAgo: 2,
  },
  {
    id: '900106',
    author: 'pw_testing',
    name: '自动化沙盒实验室',
    date: '2026-12-21',
    text: '用 Playwright 跑断网 Chrome MV3 扩展回归时，加上 --host-resolver-rules=MAP * ~NOTFOUND 可以物理确保零公网流量。',
    code: "args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking']",
    links: [{ url: 'https://github.com/microsoft/playwright', label: 'github.com/microsoft/playwright' }],
    bmStatus: 'read',
    bmSaved: '2026-12-22',
    fpDaysAgo: 3,
  },
  {
    id: '900107',
    author: 'bun_notes',
    name: 'JS Runtime 观察',
    date: '2026-12-20',
    text: '快速脚本基准记录，单文件打包和冷启动耗时对比表。',
    links: [{ url: 'https://github.com/oven-sh/bun', label: 'github.com/oven-sh/bun' }],
    fpDaysAgo: 4,
  },
  {
    id: '900108',
    author: 'mori',
    name: 'Mori',
    date: '2025-06-28',
    text: 'RT Thread 实时嵌入式系统内核阅读手记（测试本人原创帖以 RT 开头绝不被分类器误判成纯转发）。',
    links: [{ url: 'https://github.com/rt-thread/rt-thread', label: 'github.com/rt-thread/rt-thread' }],
    selfMonth: '2025-06',
  },
  {
    id: '900109',
    author: 'sec_audit',
    name: '安全边界用例（XSS 与危险协议字面量展示测试）',
    date: '2026-12-24',
    text: '恶意载荷字面量渲染测试：<img src=x onerror="window.__xss=1"> 与 file:///etc/passwd 不得执行或作为外链放行。',
    links: [{ url: 'javascript:alert(1)', label: '危险伪链接测试（应被拦截）' }],
    bmStatus: 'read',
    bmSaved: '2026-12-24',
  },
  {
    id: '900110',
    author: ' quiet_reader',
    name: '慢读备忘',
    date: '2026-12-19',
    text: '纯文字思考帖（无任何外链）：好的工具应该在不需要它的时候完全隐形，需要找回一条资料时按一下快捷键就在手边。',
    links: [],
    bmStatus: 'read',
    bmSaved: '2026-12-19',
  },
  {
    id: '900111',
    author: 'vitest_core',
    name: 'Vitest 技巧',
    date: '2026-12-23',
    text: '用 happy-dom 测 Shadow DOM 遮罩时，记得同时核对 activeElement 是否平滑转移到了展开按钮。',
    links: [{ url: 'https://github.com/vitest-dev/vitest', label: 'github.com/vitest-dev/vitest' }],
    fpDaysAgo: 2,
  },
  {
    id: '900112',
    author: 'sqlite_internals',
    name: 'SQLite 架构解析',
    date: '2026-12-18',
    text: '为什么几百张图片快照不该直接塞进 SQLite BLOB 页：内容寻址外部文件 media/sha256 配合引用计数能让主库保持几 MB 极速扫描。',
    links: [{ url: 'https://github.com/sqlite/sqlite', label: 'github.com/sqlite/sqlite' }],
    bmStatus: 'archived',
    bmSaved: '2026-12-18',
    hasImg: true,
  },
  {
    id: '900113',
    author: 'mori',
    name: 'Mori',
    date: '2026-11-09',
    text: '十一月整理了深模块（Deep Modules）接口设计原则：小接口隐藏复杂状态机，测试直接跨同一道 Seam 验证。',
    links: [],
    selfMonth: '2026-11',
  },
  {
    id: '900114',
    author: 'mac_windowing',
    name: 'macOS 窗口机制笔记',
    date: '2026-12-25',
    text: 'NSPanel 浮层与 showInactive 置顶参考窗同开时，千万别盲调 app.hide()，否则会把旁边正在对照看的参考卡一并藏掉。',
    links: [{ url: 'https://github.com/electron/electron', label: 'github.com/electron/electron' }],
    bmStatus: 'read',
    bmSaved: '2026-12-25',
    fpDaysAgo: 0.5,
  },
  {
    id: '900115',
    author: 'eslint_arch',
    name: '工程架构护栏',
    date: '2026-12-20',
    text: '用 ESLint no-restricted-imports 把 main / render / shared 分层锁死，防止业务模块互相偷导表结构。',
    links: [{ url: 'https://github.com/eslint/eslint', label: 'github.com/eslint/eslint' }],
    fpDaysAgo: 5,
  },
  {
    id: '900116',
    author: 'ts_patterns',
    name: 'TypeScript 类型手记',
    date: '2026-12-21',
    text: '跨进程 IPC 消息一律做定长与窄枚举校验，绝不暴露通用 SQL 字符串入口。',
    links: [{ url: 'https://github.com/microsoft/typescript', label: 'github.com/microsoft/typescript' }],
    bmStatus: 'read',
    bmSaved: '2026-12-21',
  },
  {
    id: '900117',
    author: 'radix_a11y',
    name: '键盘无障碍细节',
    date: '2026-12-22',
    text: '中文拼音输入法选词期间 event.isComposing 为 true，搜索框的上下键和回车必须完全让位给候选词框。',
    links: [{ url: 'https://github.com/radix-ui/primitives', label: 'github.com/radix-ui/primitives' }],
    fpDaysAgo: 3,
  },
  {
    id: '900118',
    author: 'katex_math',
    name: '实验统计方法',
    date: '2026-12-17',
    text: '2x2 交替对照实验统计每百帖净减少打断次数时，遮罩自身吸睛与好奇点开查看的成本必须算进开启组打断项。',
    links: [{ url: 'https://github.com/katex/katex', label: 'github.com/katex/katex' }],
    bmStatus: 'read',
    bmSaved: '2026-12-17',
  },
  {
    id: '900119',
    author: 'shortlink_only',
    name: '短链安全示例',
    date: '2026-12-24',
    text: '仅包含 t.co 短链且不做后台联网解短链的样本帖，按回车应展开操作菜单而非跳走。',
    links: [{ url: 'https://t.co/xh_short_only_19', label: 't.co/xh_short_only_19', isShortLink: true }],
    fpDaysAgo: 1,
  },
  {
    id: '900120',
    author: 'mori',
    name: 'Mori',
    date: '2025-12-03',
    text: '去年十二月写的浏览器虚拟列表等高几何笔记：绝不能 display:none 删高度，否则回滚锚点必抖。',
    links: [],
    selfMonth: '2025-12',
  },
  {
    id: '900121',
    author: 'opfs_storage',
    name: 'Web Storage 深度实践',
    date: '2026-12-23',
    text: '纯扩展模式下把压缩图文快照放进扩展源 OPFS，配合 unlimitedStorage 既不挤爆 10MB storage.local 也不污染系统下载目录。',
    links: [{ url: 'https://github.com/whatwg/fs', label: 'github.com/whatwg/fs' }],
    bmStatus: 'read',
    bmSaved: '2026-12-23',
    hasImg: true,
  },
  {
    id: '900122',
    author: 'cli_tools',
    name: '终端效率控',
    date: '2026-12-22',
    text: 'ripgrep 与 fd 的日常组合参数备忘，适合放在置顶参考卡里边看边配。',
    code: "rg --files --hidden -g '!.git' | head -n 50",
    links: [
      { url: 'https://github.com/burntsushi/ripgrep', label: 'github.com/burntsushi/ripgrep' },
      { url: 'https://github.com/sharkdp/fd', label: 'github.com/sharkdp/fd' },
    ],
    fpDaysAgo: 2,
  },
  {
    id: '900123',
    author: 'crdt_skeptic',
    name: '分布式存储反思',
    date: '2026-12-25',
    text: '同一台电脑上的两个本地客户端搞双主双向同步纯属自找麻烦，单分区同一时刻只留一个权威写主才是正解。',
    links: [],
    bmStatus: 'read',
    bmSaved: '2026-12-25',
  },
];

export const PHASE1_SYNTHETIC_RECORDS: readonly SyntheticKnowledgeRecord[] = [
  ...MORI_SEEDS.map((s): SyntheticKnowledgeRecord => ({
    partitionId: 'part_01mori',
    postId: s.id,
    authorHandle: s.author,
    authorName: s.name,
    publishedDate: s.date,
    isSyntheticSample: true,
    persistentSnapshot:
      s.bmStatus || s.selfMonth
        ? {
            text: s.text,
            isExcerpt: s.isExcerpt,
            codeSnippet: s.code,
            externalLinks: s.links,
            bookmark: s.bmStatus
              ? {
                  savedDate: s.bmSaved ?? s.date,
                  status: s.bmStatus,
                  hasImageSnapshot: s.hasImg,
                }
              : undefined,
            selfTimelineMonth: s.selfMonth,
          }
        : undefined,
    footprintSnapshot:
      s.fpDaysAgo !== undefined
        ? {
            seenAtMs: SYNTHETIC_BASE_NOW_MS - s.fpDaysAgo * DAY_MS,
            expiresAtMs: SYNTHETIC_BASE_NOW_MS + (7 - s.fpDaysAgo) * DAY_MS,
            seenLabel: s.fpDaysAgo < 1 ? '今天看过' : `${Math.round(s.fpDaysAgo)} 天前看过`,
            text: s.text,
            isExcerpt: s.isExcerpt,
            externalLinks: s.links,
          }
        : undefined,
  })),
  // Item 24 in part_01mori: Bookmark has linkless summary, while the ONLY repo link was in an EXPIRED 9-day-old footprint!
  {
    partitionId: 'part_01mori',
    postId: '900124',
    authorHandle: 'expired_case',
    authorName: '过期剥离验证样本',
    publishedDate: '2026-12-15',
    isSyntheticSample: true,
    persistentSnapshot: {
      text: '早期未展开保存的简短收藏摘要（本身不含仓库外链，用于验证足迹满 7 天过期后旧足迹独有外链绝不可再被搜出）。',
      isExcerpt: true,
      externalLinks: [],
      bookmark: {
        savedDate: '2026-12-15',
        status: 'read',
      },
    },
    footprintSnapshot: {
      seenAtMs: SYNTHETIC_BASE_NOW_MS - 9 * DAY_MS,
      expiresAtMs: SYNTHETIC_BASE_NOW_MS - 2 * DAY_MS, // Expired 2 days ago!
      seenLabel: '9 天前看过（已过期）',
      text: '展开后曾路过 https://github.com/expired-org/ghost-repo 但该足迹已超 7 天失效',
      externalLinks: [
        { url: 'https://github.com/expired-org/ghost-repo', label: 'github.com/expired-org/ghost-repo' },
      ],
    },
  },
  // 6 isolated records in second partition `part_02work` (@mori_work) to verify strict partition isolation!
  ...[
    {
      id: '900201',
      author: 'infra_team',
      name: 'Infra SRE',
      date: '2026-12-24',
      text: '工作分区专属样本：OpenTelemetry Collector 采样率调优手册（切到 @mori 分区时绝不可见）。',
      link: 'https://github.com/open-telemetry/opentelemetry-collector',
      status: 'unread' as const,
    },
    {
      id: '900202',
      author: 'db_ops',
      name: 'Postgres Notes',
      date: '2026-12-22',
      text: '工作分区专属样本：PgBouncer 连接池事务级复用排查清单。',
      link: 'https://github.com/pgbouncer/pgbouncer',
      status: 'unread' as const,
    },
    {
      id: '900203',
      author: 'ci_bot',
      name: 'GitHub Actions 治理',
      date: '2026-12-21',
      text: '工作分区专属样本：纯数据仓库分支保护与 JSON Schema 自动校验工作流。',
      link: 'https://github.com/ajv-validator/ajv',
      status: 'read' as const,
    },
    {
      id: '900204',
      author: 'mori_work',
      name: 'Mori Work',
      date: '2026-10-12',
      text: '工作分区本人十月复盘：内部组件无障碍键盘巡检清单。',
      link: 'https://github.com/dequelabs/axe-core',
      status: 'read' as const,
      selfMonth: '2026-10',
    },
    {
      id: '900205',
      author: 'go_runtime',
      name: 'Go 并发笔记',
      date: '2026-12-18',
      text: '工作分区专属样本：Unix Domain Socket 0600 权限与 EOF 退出清理。',
      link: 'https://github.com/golang/go',
      status: 'read' as const,
    },
    {
      id: '900206',
      author: 'doc_system',
      name: '技术写作规范',
      date: '2026-12-16',
      text: '工作分区专属样本：ADR 历史替代关系归档约定。',
      link: 'https://github.com/joelparkerhenderson/architecture-decision-record',
      status: 'archived' as const,
    },
  ].map((w): SyntheticKnowledgeRecord => ({
    partitionId: 'part_02work',
    postId: w.id,
    authorHandle: w.author,
    authorName: w.name,
    publishedDate: w.date,
    isSyntheticSample: true,
    persistentSnapshot: {
      text: w.text,
      externalLinks: [{ url: w.link, label: w.link.replace('https://', '') }],
      bookmark: {
        savedDate: w.date,
        status: w.status,
      },
      selfTimelineMonth: w.selfMonth,
    },
  })),
];
