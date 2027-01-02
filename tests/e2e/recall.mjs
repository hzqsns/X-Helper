// Offline isolated F05 On-This-Day & Personal Timeline E2E verification (Chrome EXT_IDB + Desktop SHARED_SQLITE).
// Strictly zero live network, zero personal profile access, zero OS notification calls, zero post-body logging,
// and zero direct database injection of recall/timeline records.
import { testMain } from '../fixtures/desktop-build.mjs';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { chromium, _electron as electron } from 'playwright-core';
import { registerHost } from '../../scripts/native-host.mjs';

const OWNER_MORI_ID = '1874000000000000042';
const OWNER_ALICE_ID = '1874000000000000099';
const FOREIGN_BOB_ID = '1874000000000000777';

// Machine-only markers embedded inside sanitized synthetic posts so assertions inspect order/presence
// inside the browser without ever returning or printing post prose to stdout/stderr.
const MARKERS = Object.freeze({
  Y1_EARLY: '[SYNTH_A_Y1_EARLY]',
  Y1_EARLY_TAIL: '[SYNTH_A_Y1_EARLY_TAIL]',
  Y1_LATE: '[SYNTH_A_Y1_LATE]',
  Y2_ONLY: '[SYNTH_A_Y2_ONLY]',
  Y2_PASSIVE: '[SYNTH_A_Y2_PASSIVE]',
  Y2_NEIGHBOR: '[SYNTH_A_Y2_NEIGHBOR]',
  Y2_ADJMONTH: '[SYNTH_A_Y2_ADJMONTH]',
  Y3_T1: '[SYNTH_A_Y3_T1]',
  Y3_T2: '[SYNTH_A_Y3_T2]',
  B_SAME_ID: '[SYNTH_B_SAME_ID]',
  NOISE_CURYEAR: '[SYNTH_NOISE_CURYEAR]',
  NOISE_GAPADJ: '[SYNTH_NOISE_GAPADJ]',
  NOISE_REPOST: '[SYNTH_NOISE_REPOST]',
  NOISE_REPLY: '[SYNTH_NOISE_REPLY]',
  NOISE_FOREIGN: '[SYNTH_NOISE_FOREIGN]',
  NOISE_DM: '[SYNTH_NOISE_DM]',
});

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = (CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(entries) {
  const localChunks = [];
  const centralChunks = [];
  let localOffset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const rawBytes = Buffer.from(entry.content, 'utf8');
    const compressed = deflateRawSync(rawBytes);
    const checksum = crc32(rawBytes);

    const localHeader = Buffer.alloc(30 + nameBytes.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed 2.0
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename, exact sizes upfront (bit 3 = 0)
    localHeader.writeUInt16LE(8, 8); // Deflate
    localHeader.writeUInt16LE(0x4800, 10);
    localHeader.writeUInt16LE(0x5821, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(rawBytes.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBytes.copy(localHeader, 30);

    const centralHeader = Buffer.alloc(46 + nameBytes.length);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0x4800, 12);
    centralHeader.writeUInt16LE(0x5821, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(rawBytes.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(localOffset, 42);
    nameBytes.copy(centralHeader, 46);

    localChunks.push(localHeader, compressed);
    centralChunks.push(centralHeader);
    localOffset += localHeader.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDir, eocd]);
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatTwitterCreatedAt(year, monthNum, dayNum, hour, minute, second, tzOffsetToken) {
  const dow = WEEKDAYS[new Date(Date.UTC(year, monthNum - 1, dayNum)).getUTCDay()];
  const mon = MONTHS[monthNum - 1];
  const dd = String(dayNum).padStart(2, '0');
  const hh = String(hour).padStart(2, '0');
  const mi = String(minute).padStart(2, '0');
  const ss = String(second).padStart(2, '0');
  return `${dow} ${mon} ${dd} ${hh}:${mi}:${ss} ${tzOffsetToken} ${year}`;
}

function formatIsoInstantAtZone(year, monthNum, dayNum, hour, minute, second, isoOffsetSuffix) {
  const mm = String(monthNum).padStart(2, '0');
  const dd = String(dayNum).padStart(2, '0');
  const hh = String(hour).padStart(2, '0');
  const mi = String(minute).padStart(2, '0');
  const ss = String(second).padStart(2, '0');
  return `${year}-${mm}-${dd}T${hh}:${mi}:${ss}${isoOffsetSuffix}`;
}

function resolveRecallTestCalendar() {
  const now = new Date();
  // Avoid running near midnight in the chosen zone so civil today stays constant throughout execution.
  const nearUtcMidnight = now.getUTCHours() === 23 && now.getUTCMinutes() >= 40;
  const timeZone = nearUtcMidnight ? 'Asia/Shanghai' : 'UTC';
  const tzOffsetToken = timeZone === 'Asia/Shanghai' ? '+0800' : '+0000';
  const isoOffsetSuffix = timeZone === 'Asia/Shanghai' ? '+08:00' : 'Z';

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const currentYear = Number(parts.find(p => p.type === 'year').value);
  const mm = parts.find(p => p.type === 'month').value;
  const dd = parts.find(p => p.type === 'day').value;
  const monthNum = Number(mm);
  const dayNum = Number(dd);

  const isLeapFeb29 = monthNum === 2 && dayNum === 29;
  const [y1, y2, y3] = isLeapFeb29
    ? [currentYear - 4, currentYear - 8, currentYear - 12]
    : [currentYear - 1, currentYear - 3, currentYear - 5];
  const gapYear = y1 - 1;
  const neighborDayNum = dayNum === 15 ? 10 : 15;
  const gapAdjDayNum = dayNum === 20 ? 18 : 20;
  const adjMonthDelta = monthNum === 1 ? 1 : -1;
  const adjMonthNum = monthNum + adjMonthDelta;

  return {
    timeZone,
    tzOffsetToken,
    isoOffsetSuffix,
    currentYear,
    monthNum,
    dayNum,
    mm,
    dd,
    monthDay: `${mm}-${dd}`,
    todayIso: `${currentYear}-${mm}-${dd}`,
    y1,
    y2,
    y3,
    gapYear,
    neighborDayNum,
    neighborDd: String(neighborDayNum).padStart(2, '0'),
    gapAdjDayNum,
    adjMonthDelta,
    adjMonthNum,
    adjMonthIso: `${y2}-${String(adjMonthNum).padStart(2, '0')}`,
    y2MonthIso: `${y2}-${mm}`,
  };
}

function makeAccountJs(accountId, username, displayName) {
  return `window.YTD.account.part0 = ${JSON.stringify(
    [{ account: { accountId, username, accountDisplayName: displayName } }],
    null,
    2,
  )};`;
}

async function writeSyntheticArchiveFiles(archivesDir, cal) {
  const {
    tzOffsetToken,
    currentYear,
    monthNum,
    dayNum,
    y1,
    y2,
    y3,
    gapYear,
    neighborDayNum,
    gapAdjDayNum,
    adjMonthNum,
  } = cal;

  const y1EarlyLongText = [
    `RT 实时调度基线整理 ${MARKERS.Y1_EARLY}`,
    '第一段：核对单分区本地事务顺序与月日复合索引边界。',
    '第二段：验证非转发技术笔记以 RT 前缀开头时保留原创分类。',
    '第三段：确认列表默认四行预览不伪造节选徽标。',
    '第四段：点击本机展开按钮后完整读取后续行。',
    `第五段：本机全文尾行核验锚点 ${MARKERS.Y1_EARLY_TAIL}`,
  ].join('\n');

  // Part 0 intentionally places 18:00 ('1000000018') before 09:00 ('9000000009') so both input order
  // and ASCII ID order oppose chronological order, plus out-of-order self-thread child '3000000002'
  // before its parent '3000000001' (in Part 1) at the exact same 08:00 timestamp.
  const moriPart0 = `window.YTD.tweets.part0 = ${JSON.stringify([
    {
      tweet: {
        id_str: '1000000018',
        created_at: formatTwitterCreatedAt(y1, monthNum, dayNum, 18, 0, 0, tzOffsetToken),
        full_text: `晚间本地索引结构复盘 ${MARKERS.Y1_LATE}`,
        entities: { user_mentions: [], urls: [] },
      },
    },
    {
      tweet: {
        id_str: '9000000009',
        retweeted: false,
        created_at: formatTwitterCreatedAt(y1, monthNum, dayNum, 9, 0, 0, tzOffsetToken),
        full_text: y1EarlyLongText,
        entities: { user_mentions: [], urls: [] },
      },
    },
    {
      tweet: {
        id_str: '3000000002',
        in_reply_to_status_id_str: '3000000001',
        in_reply_to_user_id_str: OWNER_MORI_ID,
        created_at: formatTwitterCreatedAt(y3, monthNum, dayNum, 8, 0, 0, tzOffsetToken),
        full_text: `跨年连续自串推续帖记录 ${MARKERS.Y3_T2}`,
        entities: { user_mentions: [], urls: [] },
      },
    },
    {
      tweet: {
        id_str: '8000000001',
        created_at: formatTwitterCreatedAt(currentYear, monthNum, dayNum, 0, 0, 5, tzOffsetToken),
        full_text: `当年同月日记录不入往年今日 ${MARKERS.NOISE_CURYEAR}`,
        entities: { user_mentions: [], urls: [] },
      },
    },
    {
      tweet: {
        id_str: '7000000001',
        retweeted: true,
        created_at: formatTwitterCreatedAt(y2, monthNum, dayNum, 15, 0, 0, tzOffsetToken),
        full_text: `RT @bob: 纯转发条目排除样本 ${MARKERS.NOISE_REPOST}`,
      },
    },
    {
      tweet: {
        id_str: '7000000002',
        in_reply_to_status_id_str: '8880001',
        in_reply_to_user_id_str: FOREIGN_BOB_ID,
        created_at: formatTwitterCreatedAt(y2, monthNum, dayNum, 16, 0, 0, tzOffsetToken),
        full_text: `@bob 普通回复他人排除样本 ${MARKERS.NOISE_REPLY}`,
      },
    },
  ])};`;

  const moriPart1 = `window.YTD.tweets.part1 = ${JSON.stringify([
    {
      tweet: {
        id_str: '5000002024',
        created_at: formatTwitterCreatedAt(y2, monthNum, dayNum, 12, 0, 0, tzOffsetToken),
        full_text: `工作区离线归档首轮记录 ${MARKERS.Y2_ONLY}`,
        entities: { user_mentions: [], urls: [] },
      },
    },
    {
      tweet: {
        id_str: '5000002099',
        created_at: formatTwitterCreatedAt(y2, monthNum, neighborDayNum, 14, 0, 0, tzOffsetToken),
        full_text: `同月邻日时间轴对照记录 ${MARKERS.Y2_NEIGHBOR}`,
        entities: { user_mentions: [], urls: [] },
      },
    },
    {
      tweet: {
        id_str: '5000002199',
        created_at: formatTwitterCreatedAt(y2, adjMonthNum, 10, 10, 0, 0, tzOffsetToken),
        full_text: `跨月阅读对照记录 ${MARKERS.Y2_ADJMONTH}`,
        entities: { user_mentions: [], urls: [] },
      },
    },
    {
      tweet: {
        id_str: '3000000001',
        created_at: formatTwitterCreatedAt(y3, monthNum, dayNum, 8, 0, 0, tzOffsetToken),
        full_text: `跨年连续自串推首帖记录 ${MARKERS.Y3_T1}`,
        entities: { user_mentions: [], urls: [] },
      },
    },
    {
      tweet: {
        id_str: '8000000002',
        created_at: formatTwitterCreatedAt(gapYear, monthNum, gapAdjDayNum, 11, 0, 0, tzOffsetToken),
        full_text: `缺年邻日不借用样本 ${MARKERS.NOISE_GAPADJ}`,
        entities: { user_mentions: [], urls: [] },
      },
    },
    {
      tweet: {
        id_str: '7000000003',
        user_id_str: FOREIGN_BOB_ID,
        created_at: formatTwitterCreatedAt(y2, monthNum, dayNum, 17, 0, 0, tzOffsetToken),
        full_text: `非本人作者排除样本 ${MARKERS.NOISE_FOREIGN}`,
      },
    },
  ])};`;

  const moriFullZip = buildZipBuffer([
    { name: 'data/account.js', content: makeAccountJs(OWNER_MORI_ID, 'mori', 'Mori') },
    { name: 'data/tweets-part1.js', content: moriPart1 },
    { name: 'data/tweets.js', content: moriPart0 },
    {
      name: 'data/direct-messages.js',
      content: `window.YTD.direct_messages.part0 = [{"dmConversation":{"messages":[{"text":"${MARKERS.NOISE_DM}"}]}}];`,
    },
  ]);

  // Older partial archive missing Y1 posts, Y3_T2, and web_passive post 6000002024 (AC-F05-01 re-import must not delete!).
  const moriSubsetZip = buildZipBuffer([
    { name: 'data/account.js', content: makeAccountJs(OWNER_MORI_ID, 'mori', 'Mori') },
    {
      name: 'data/tweets.js',
      content: `window.YTD.tweets.part0 = ${JSON.stringify([
        {
          tweet: {
            id_str: '3000000001',
            created_at: formatTwitterCreatedAt(y3, monthNum, dayNum, 8, 0, 0, tzOffsetToken),
            full_text: `跨年连续自串推首帖记录 ${MARKERS.Y3_T1}`,
            entities: { user_mentions: [], urls: [] },
          },
        },
        {
          tweet: {
            id_str: '5000002024',
            created_at: formatTwitterCreatedAt(y2, monthNum, dayNum, 12, 0, 0, tzOffsetToken),
            full_text: `工作区离线归档首轮记录 ${MARKERS.Y2_ONLY}`,
            entities: { user_mentions: [], urls: [] },
          },
        },
      ])};`,
    },
  ]);

  // Second partition (@alice) archive sharing exact postId '5000002024' to test cross-account rejection & partition isolation.
  const aliceZip = buildZipBuffer([
    { name: 'data/account.js', content: makeAccountJs(OWNER_ALICE_ID, 'alice', 'Alice') },
    {
      name: 'data/tweets.js',
      content: `window.YTD.tweets.part0 = ${JSON.stringify([
        {
          tweet: {
            id_str: '5000002024',
            created_at: formatTwitterCreatedAt(y2, monthNum, dayNum, 10, 0, 0, tzOffsetToken),
            full_text: `第二分区同编号独立记录 ${MARKERS.B_SAME_ID}`,
            entities: { user_mentions: [], urls: [] },
          },
        },
      ])};`,
    },
  ]);

  assert.equal(moriFullZip.readUInt32LE(0), 0x04034b50);
  assert.equal(moriFullZip.readUInt32LE(moriFullZip.length - 22), 0x06054b50);

  const paths = {
    moriFullZipPath: join(archivesDir, 'mori-official-archive.zip'),
    moriSubsetZipPath: join(archivesDir, 'mori-older-subset.zip'),
    aliceZipPath: join(archivesDir, 'alice-official-archive.zip'),
  };
  await writeFile(paths.moriFullZipPath, moriFullZip);
  await writeFile(paths.moriSubsetZipPath, moriSubsetZip);
  await writeFile(paths.aliceZipPath, aliceZip);
  return paths;
}

function buildSyntheticXHomeHtml(handle, accountId) {
  return `<!doctype html><meta charset="utf-8"><title>Synthetic X Home</title>
  <a href="/${handle}" data-testid="AppTabBar_Profile_Link" data-account-id="${accountId}">@${handle}</a>
  <main data-testid="primaryColumn">
    <nav role="tablist">
      <button role="tab" aria-selected="true">为你推荐</button>
      <button role="tab" aria-selected="false">正在关注</button>
    </nav>
  </main>`;
}

function buildSyntheticMoriProfileHtml(cal) {
  const passiveIso = formatIsoInstantAtZone(
    cal.y2,
    cal.monthNum,
    cal.dayNum,
    15,
    30,
    0,
    cal.isoOffsetSuffix,
  );
  const y1EarlyIso = formatIsoInstantAtZone(
    cal.y1,
    cal.monthNum,
    cal.dayNum,
    9,
    0,
    0,
    cal.isoOffsetSuffix,
  );
  const ldJson = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'ProfilePage',
    mainEntity: {
      '@type': 'Person',
      identifier: OWNER_MORI_ID,
      additionalName: 'mori',
      name: 'Mori',
    },
  });
  return `<!doctype html><meta charset="utf-8"><title>Mori Synthetic Profile</title>
  <script type="application/ld+json">${ldJson}</script>
  <a href="/mori" data-testid="AppTabBar_Profile_Link" data-account-id="${OWNER_MORI_ID}">@mori</a>
  <div data-testid="UserName" data-account-id="${OWNER_MORI_ID}"><span>Mori</span><span>@mori</span></div>
  <main data-testid="primaryColumn">
    <div data-testid="cellInnerDiv">
      <article data-testid="tweet" data-author-account-id="${OWNER_MORI_ID}" id="passive-new">
        <div data-testid="User-Name"><a href="/mori/status/6000002024">@mori <time datetime="${passiveIso}">1y</time></a></div>
        <div data-testid="tweetText">网页被动收录本人补充记录 ${MARKERS.Y2_PASSIVE}</div>
      </article>
    </div>
    <div data-testid="cellInnerDiv">
      <article data-testid="tweet" data-author-account-id="${OWNER_MORI_ID}" id="passive-short-dup">
        <div data-testid="User-Name"><a href="/mori/status/9000000009">@mori <time datetime="${y1EarlyIso}">1y</time></a></div>
        <div data-testid="tweetText">RT 实时调度折叠短节选 ${MARKERS.Y1_EARLY}</div>
        <button data-testid="tweet-text-show-more-link" type="button">显示更多</button>
      </article>
    </div>
  </main>`;
}

async function scanMarkersInScope(locator, years = []) {
  return locator.evaluate(
    (root, { markerEntries, yearList }) => {
      const text = root.textContent ?? '';
      const hits = [];
      for (const [key, token] of markerEntries) {
        const idx = text.indexOf(token);
        if (idx >= 0) hits.push({ key, idx });
      }
      hits.sort((a, b) => a.idx - b.idx);
      const yearOrder = yearList
        .map(year => ({ year, idx: text.indexOf(`${year} 年`) }))
        .filter(entry => entry.idx >= 0)
        .sort((a, b) => a.idx - b.idx)
        .map(entry => entry.year);
      return {
        orderedKeys: hits.map(h => h.key),
        yearOrder,
        hasArchiveBadge: text.includes('X 档案'),
        hasPassiveBadge: text.includes('网页收录'),
        hasExcerptBadge: [...root.querySelectorAll('.xh-recall-badge')].some(b => b.textContent.trim() === '节选'),
      };
    },
    {
      markerEntries: Object.entries(MARKERS).filter(([key]) => key !== 'Y1_EARLY_TAIL'),
      yearList: years,
    },
  );
}

async function hasTailMarker(locator) {
  return locator.evaluate(
    (root, tailToken) => (root.textContent ?? '').includes(tailToken),
    MARKERS.Y1_EARLY_TAIL,
  );
}

async function waitForOrderedMarkers(locator, expectedKeys, years = [], timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let lastScan = { orderedKeys: [], yearOrder: [], hasArchiveBadge: false, hasPassiveBadge: false, hasExcerptBadge: false };
  while (Date.now() < deadline) {
    if ((await locator.count()) > 0) {
      lastScan = await scanMarkersInScope(locator.first(), years);
      if (
        lastScan.orderedKeys.length === expectedKeys.length &&
        lastScan.orderedKeys.every((k, idx) => k === expectedKeys[idx])
      ) {
        return lastScan;
      }
    }
    await new Promise(r => setTimeout(r, 90));
  }
  assert.deepEqual(lastScan.orderedKeys, expectedKeys, 'Recall marker sequence mismatch');
  return lastScan;
}

async function openRecallEntry(page) {
  const direct = page.getByTestId('recall-open');
  if ((await direct.count()) === 0) {
    const timelineBtn = page.getByRole('button', { name: /个人时间轴|那年今日/ }).first();
    await timelineBtn.waitFor({ state: 'visible', timeout: 5000 });
    await timelineBtn.click();
  }
  await direct.first().waitFor({ state: 'visible', timeout: 5000 });
  await direct.first().click();
}

async function selectRecallPartitionByHandle(page, handle) {
  const partLoc = page.getByTestId('recall-partition');
  if ((await partLoc.count()) === 0) {
    const switchBtn = page
      .getByRole('button', { name: /切换账号|切换分区|重新选区|选择账号|选择分区|锁定账号选择/ })
      .first();
    if ((await switchBtn.count()) > 0 && (await switchBtn.isVisible())) {
      await switchBtn.click();
    }
  }
  await partLoc.first().waitFor({ state: 'visible', timeout: 5000 });
  const tagName = await partLoc.first().evaluate(el => el.tagName);
  if (tagName === 'SELECT') {
    const optionVal = await partLoc.first().evaluate((sel, h) => {
      const opt = [...sel.options].find(o => o.text.toLowerCase().includes(h.toLowerCase()));
      return opt ? opt.value : '';
    }, handle);
    assert.notEqual(optionVal, '', `Partition option for @${handle} must exist`);
    await partLoc.first().selectOption(optionVal);
    return;
  }
  const matching = partLoc.filter({ hasText: new RegExp(handle, 'i') }).first();
  await matching.waitFor({ state: 'visible', timeout: 5000 });
  await matching.click();
}

async function ensureRecallFilesInput(page) {
  const filesInput = page.getByTestId('recall-files');
  if ((await filesInput.count()) > 0) return filesInput.first();

  const enableTimelineBtn = page.getByRole('button', { name: /开启.*时间轴|启用.*时间轴/ }).first();
  if ((await enableTimelineBtn.count()) > 0 && (await enableTimelineBtn.isVisible())) {
    await enableTimelineBtn.click();
  }
  if ((await filesInput.count()) > 0) return filesInput.first();

  const openImportBtn = page
    .getByRole('button', { name: /导入\s*X?\s*档案|导入官方档案|重新导入|导入档案|回顾设置/ })
    .first();
  if ((await openImportBtn.count()) > 0 && (await openImportBtn.isVisible())) {
    await openImportBtn.click();
    if ((await filesInput.count()) === 0) {
      const nestedImport = page.getByRole('button', { name: /导入\s*X?\s*档案|导入官方档案|导入档案/ }).first();
      if ((await nestedImport.count()) > 0 && (await nestedImport.isVisible())) {
        await nestedImport.click();
      }
    }
  }
  await filesInput.first().waitFor({ state: 'attached', timeout: 5000 });
  return filesInput.first();
}

async function importArchiveThroughUi(page, zipPath, expectedHandle) {
  const input = await ensureRecallFilesInput(page);
  await input.setInputFiles(zipPath);

  const confirmBtn = page.getByTestId('recall-import').first();
  await confirmBtn.waitFor({ state: 'visible', timeout: 6000 });

  const hasExpectedHandle = await page.evaluate(
    h => (document.body.textContent ?? '').toLowerCase().includes(h.toLowerCase()),
    expectedHandle,
  );
  assert.equal(hasExpectedHandle, true, `Archive confirmation UI must display @${expectedHandle}`);

  if (await confirmBtn.isDisabled()) {
    const checkboxes = page.locator('input[type="checkbox"]:not([role="switch"])');
    const cbCount = await checkboxes.count();
    for (let i = 0; i < cbCount; i += 1) {
      const cb = checkboxes.nth(i);
      if ((await cb.isVisible()) && !(await cb.isChecked())) {
        await cb.check();
      }
    }
  }
  await page.waitForFunction(
    () => {
      const btn = document.querySelector('[data-testid="recall-import"]');
      return Boolean(btn && !btn.hasAttribute('disabled'));
    },
    null,
    { timeout: 5000 },
  );
  await confirmBtn.click();
}

async function ensureRecallListOpen(page) {
  const list = page.getByTestId('recall-list');
  if ((await list.count()) > 0 && (await list.first().isVisible())) {
    return list.first();
  }
  const mainOpen = page.getByRole('button', { name: '重新查看', exact: true });
  if ((await mainOpen.count()) > 0 && (await mainOpen.first().isVisible())) {
    await mainOpen.first().click();
  } else {
    const byText = page.getByRole('button', { name: /那年今日|重新查看|返回回顾/ }).first();
    if ((await byText.count()) > 0 && (await byText.isVisible())) {
      await byText.click();
    }
  }
  await list.first().waitFor({ state: 'visible', timeout: 6000 });
  return list.first();
}

async function filterRecallYear(page, currentYear, targetYear) {
  if (targetYear === null) {
    const allBtn = page.getByRole('button', { name: /^(?:✓\s*)?全部$/ }).first();
    if ((await allBtn.count()) > 0 && (await allBtn.isVisible())) {
      await allBtn.click();
      return;
    }
    const yearSelect = page.getByRole('combobox', { name: /选择年份|年份/ }).first();
    await yearSelect.selectOption('');
    return;
  }
  const relYears = currentYear - targetYear;
  const relPattern = new RegExp(`^(?:✓\\s*)?${relYears}\\s*年前$|^(?:✓\\s*)?${targetYear}(?:\\s*年)?$`);
  const yearBtn = page.getByRole('button', { name: relPattern }).first();
  if ((await yearBtn.count()) > 0 && (await yearBtn.isVisible())) {
    await yearBtn.click();
    return;
  }
  const yearSelect = page.getByRole('combobox', { name: /选择年份|年份/ }).first();
  await yearSelect.waitFor({ state: 'visible', timeout: 5000 });
  const val = await yearSelect.evaluate((sel, y) => {
    const opt = [...sel.options].find(o => o.value === String(y) || o.text.includes(String(y)));
    return opt ? opt.value : '';
  }, targetYear);
  assert.notEqual(val, '', `Year filter option for ${targetYear} must exist`);
  await yearSelect.selectOption(val);
}

async function hideSingleVisiblePostInList(page) {
  const list = page.getByTestId('recall-list').first();
  const hideInList = list.getByTestId('recall-hide');
  if ((await hideInList.count()) === 0 || !(await hideInList.first().isVisible())) {
    const moreBtn = list.getByRole('button', { name: /更多|…|\.\.\./ }).first();
    if ((await moreBtn.count()) > 0 && (await moreBtn.isVisible())) {
      await moreBtn.click();
    }
  }
  const globalHide = page.getByTestId('recall-hide').first();
  await globalHide.waitFor({ state: 'visible', timeout: 5000 });
  await globalHide.click();
}

async function openHiddenManagerAndRestoreFirst(page, screenshotPath) {
  let hiddenEntry = page.getByTestId('recall-hidden');
  if ((await hiddenEntry.count()) === 0 || !(await hiddenEntry.first().isVisible())) {
    const settingsBtn = page.getByRole('button', { name: /回顾设置/ }).first();
    await settingsBtn.waitFor({ state: 'visible', timeout: 5000 });
    await settingsBtn.click();
  }
  hiddenEntry = page.getByTestId('recall-hidden').first();
  await hiddenEntry.waitFor({ state: 'visible', timeout: 5000 });
  await hiddenEntry.click();

  // Privacy-by-default (DESIGN-SYSTEM §2.3): date + count summary only, zero hidden post text before expanding!
  const expandDetailBtn = page.getByRole('button', { name: '展开详情' }).first();
  await expandDetailBtn.waitFor({ state: 'visible', timeout: 5000 });
  const preExpandScan = await scanMarkersInScope(page.locator('body'));
  assert.deepEqual(
    preExpandScan.orderedKeys,
    [],
    'Hidden content summary must not expose hidden post text before user clicks 展开详情',
  );
  await expandDetailBtn.click();

  const restoreBtn = page.getByTestId('recall-restore').first();
  await restoreBtn.waitFor({ state: 'visible', timeout: 5000 });
  if (screenshotPath) {
    await page.screenshot({ path: screenshotPath });
  }
  await restoreBtn.click();
  await page.getByText(/当前没有已隐藏的帖子或跳过的日期/).waitFor({ state: 'visible', timeout: 5000 });

  const backBtn = page.getByRole('button', { name: /返回那年今日|返回回顾/ }).first();
  await backBtn.waitFor({ state: 'visible', timeout: 5000 });
  await backBtn.click();
}

const extBuildPath = resolve('.output/chrome-mv3');
const manifest = JSON.parse(await readFile(join(extBuildPath, 'manifest.json'), 'utf8'));
assert.equal(manifest.permissions.includes('notifications'), false, 'System notifications must remain optional');
assert.equal((manifest.optional_permissions ?? []).includes('notifications'), true);
assert.deepEqual(manifest.content_scripts[0].matches, ['https://x.com/*']);
assert(!manifest.host_permissions);

const outDir = resolve('test-results');
await mkdir(outDir, { recursive: true });

const cal = resolveRecallTestCalendar();
const root = await mkdtemp(join(tmpdir(), 'xh-recall-e2e-'));
const userData = join(root, 'desktop');
const home = join(root, 'home');
const chromeDir = join(home, 'Library/Application Support/Google/Chrome');
const archivesDir = join(root, 'archives');
await mkdir(userData, { recursive: true });
await mkdir(chromeDir, { recursive: true });
await mkdir(archivesDir, { recursive: true });

const archivePaths = await writeSyntheticArchiveFiles(archivesDir, cal);
const unexpectedExternalRequests = [];
const pageErrors = [];

async function launchIsolatedChrome({ withHost = false } = {}) {
  const cleanEnv = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), TZ: cal.timeZone };
  delete cleanEnv.ELECTRON_RUN_AS_NODE;

  const context = await chromium.launchPersistentContext(chromeDir, {
    executablePath:
      process.env.CHROMIUM_PATH ??
      (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined),
    headless: true,
    channel: 'chromium',
    ignoreDefaultArgs: ['--disable-extensions'],
    env: cleanEnv,
    args: [
      '--enable-unsafe-extension-debugging',
      '--use-mock-keychain',
      '--password-store=basic',
      '--disable-background-networking',
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--disable-sync',
      '--proxy-server=http://127.0.0.1:9',
      '--disable-quic',
      '--no-pings',
    ],
  });

  try {
    context.setDefaultTimeout(7000);
    context.on('weberror', ev => pageErrors.push(ev.error().message));
    await context.route(/^https?:/i, route => {
      const url = route.request().url();
      if (url === 'https://x.com/home') {
        return route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: buildSyntheticXHomeHtml('mori', OWNER_MORI_ID),
        });
      }
      if (url === 'https://x.com/home?as=alice') {
        return route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: buildSyntheticXHomeHtml('alice', OWNER_ALICE_ID),
        });
      }
      if (url === 'https://x.com/mori') {
        return route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: buildSyntheticMoriProfileHtml(cal),
        });
      }
      unexpectedExternalRequests.push(url);
      return route.abort();
    });

    const cdp = await context.browser().newBrowserCDPSession();
    const manager = await context.newPage();
    await manager.goto('chrome://extensions/');
    const devMode = manager.locator('#devMode');
    if (!(await devMode.evaluate(el => el.checked))) await devMode.click();
    const { id: extId } = await cdp.send('Extensions.loadUnpacked', { path: extBuildPath });
    await manager.close();

    if (withHost) {
      await registerHost(join(chromeDir, 'NativeMessagingHosts'), userData, extId);
      await registerHost(join(home, '.config/google-chrome/NativeMessagingHosts'), userData, extId);
    }

    return { context, extId };
  } catch (err) {
    await context.close();
    throw err;
  }
}

async function launchIsolatedDesktop() {
  const cleanEnv = { ...process.env };
  delete cleanEnv.ELECTRON_RUN_AS_NODE;

  const app = await electron.launch({
    args: [testMain],
    env: {
      ...cleanEnv,
      TZ: cal.timeZone,
      XHELPER_TEST_TZ: cal.timeZone,
      XHELPER_USER_DATA_DIR: userData,
      XHELPER_TEST_MODE: '1',
      XHELPER_TEST_APPROVE_PAIRING: '1',
      XHELPER_DISABLE_BLUR_DISMISS: '1',
      XHELPER_OPEN_WORKBENCH_ON_START: '1',
      XHELPER_PREWARM_PALETTE_ON_START: '0',
    },
  });

  let workbench = null;
  for (let i = 0; i < 40; i += 1) {
    for (const w of app.windows()) {
      if (w.url().includes('window=workbench')) workbench = w;
    }
    if (workbench) break;
    await new Promise(r => setTimeout(r, 90));
  }
  assert.ok(workbench, 'Desktop Workbench window must launch');
  await workbench.waitForLoadState('domcontentloaded');
  await workbench.setViewportSize({ width: 1120, height: 760 });
  return { app, workbench };
}

async function findDesktopWindow(app, role) {
  for (let i = 0; i < 40; i += 1) {
    for (const w of app.windows()) {
      if (w.url().includes(`window=${role}`)) return w;
    }
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error(`Desktop window role=${role} not found`);
}

let chromeSession;
let desktopSession;

try {
  // =========================================================================
  // 1. Standalone Chrome Extension (EXT_IDB): Create @mori and @alice partitions via real UI
  // =========================================================================
  chromeSession = await launchIsolatedChrome({ withHost: false });
  const xTab = chromeSession.context.pages()[0];
  await xTab.goto('https://x.com/home');

  const popup = await chromeSession.context.newPage();
  await xTab.bringToFront();
  await popup.goto(`chrome-extension://${chromeSession.extId}/popup.html`);
  await popup.getByText('@mori', { exact: true }).waitFor();

  // AC-F05-09: Toolbar Popup MUST NOT have access to recall queries and MUST NOT grant notifications.
  const popupBoundaryCheck = await popup.evaluate(async () => {
    const hasNotifPerm = await new Promise(res => chrome.permissions.contains({ permissions: ['notifications'] }, res));
    const rejectedRecall = await chrome.runtime
      .sendMessage({ type: 'recall.partitions' })
      .then(r => Boolean(r && r.ok === true))
      .catch(() => false);
    return { hasNotifPerm, rejectedRecall };
  });
  assert.deepEqual(popupBoundaryCheck, { hasNotifPerm: false, rejectedRecall: false });

  const wbPromise = chromeSession.context.waitForEvent('page');
  await popup.getByRole('button', { name: /打开工作台/ }).click();
  let extWb = await wbPromise;
  await extWb.setViewportSize({ width: 1120, height: 760 });

  // Create @mori partition through real Extension Workbench Settings UI.
  await extWb.getByRole('button', { name: '设置与存储' }).click();
  const partSelect = extWb.getByRole('combobox', { name: '资料库选择' });
  await partSelect.waitFor();
  await extWb.getByRole('button', { name: '新建资料库' }).click();
  await extWb.waitForFunction(() => {
    const sel = document.querySelector('select[aria-label="资料库选择"]');
    return Boolean(sel && [...sel.options].some(o => o.text.includes('@mori')));
  });

  // Switch synthetic X page to @alice and create @alice partition through real UI as well.
  await xTab.goto('https://x.com/home?as=alice');
  await xTab.bringToFront();
  await popup.reload();
  await popup.getByText('@alice', { exact: true }).waitFor();
  await extWb.close();
  const wbAlicePromise = chromeSession.context.waitForEvent('page');
  await popup.getByRole('button', { name: /打开工作台/ }).click();
  extWb = await wbAlicePromise;
  await extWb.setViewportSize({ width: 1120, height: 760 });
  await extWb.getByRole('button', { name: '设置与存储' }).click();
  await extWb.getByRole('combobox', { name: '资料库选择' }).waitFor();
  await extWb.getByRole('button', { name: '新建资料库' }).click();
  await extWb.waitForFunction(() => {
    const sel = document.querySelector('select[aria-label="资料库选择"]');
    return Boolean(sel && [...sel.options].some(o => o.text.includes('@alice')));
  });

  // =========================================================================
  // 2. Standalone RecallWorkbench Partition Gate & Synthetic Official Archive ZIP Import
  // =========================================================================
  // Open fresh Workbench directly without relying on any active X tab (AC-F05-09).
  await popup.close();
  await xTab.goto('about:blank');
  await extWb.goto(`chrome-extension://${chromeSession.extId}/workbench.html`);
  await openRecallEntry(extWb);

  // Mandatory multi-partition gate: both @mori and @alice choices visible, 0 post content leaked.
  await extWb.getByTestId('recall-partition').first().waitFor({ state: 'visible' });
  const gateScan = await scanMarkersInScope(extWb.locator('body'), [cal.y1, cal.y2, cal.y3]);
  assert.deepEqual(gateScan.orderedKeys, [], 'Partition gate must leak 0 recall posts');
  assert.equal(await extWb.getByTestId('recall-list').count(), 0);
  await extWb.screenshot({ path: join(outDir, 'day-ext-partition-gate.png') });

  // Select @mori partition and import multi-part official archive ZIP via real file input + confirmation.
  await selectRecallPartitionByHandle(extWb, 'mori');
  await importArchiveThroughUi(extWb, archivePaths.moriFullZipPath, 'mori');

  const extRecallList = await ensureRecallListOpen(extWb);
  const initialMoriScan = await waitForOrderedMarkers(
    extRecallList,
    ['Y1_EARLY', 'Y1_LATE', 'Y2_ONLY', 'Y3_T1', 'Y3_T2'],
    [cal.y1, cal.y2, cal.y3],
  );
  assert.deepEqual(initialMoriScan.yearOrder, [cal.y1, cal.y2, cal.y3]);
  assert.equal(initialMoriScan.hasArchiveBadge, true);
  // Full archive posts have isExcerpt === false; 4-line folding must NOT show a false [节选] badge.
  assert.equal(initialMoriScan.hasExcerptBadge, false);

  // Expand 6-line Y1_EARLY post locally: initially clamped to 4 lines, clicking '展开' unclamps without [节选] badge.
  const y1EarlyCard = extRecallList.locator('article[data-post-id="9000000009"]');
  await y1EarlyCard.waitFor({ state: 'visible' });
  assert.equal(
    await y1EarlyCard.locator('.xh-recall-post-text').evaluate(el => el.classList.contains('is-clamped')),
    true,
  );
  const expandBtn = y1EarlyCard.getByRole('button', { name: '展开', exact: true });
  await expandBtn.waitFor({ state: 'visible' });
  await expandBtn.click();
  await y1EarlyCard.getByRole('button', { name: '收起正文', exact: true }).waitFor({ state: 'visible' });
  assert.equal(
    await y1EarlyCard.locator('.xh-recall-post-text').evaluate(el => el.classList.contains('is-clamped')),
    false,
  );
  assert.equal(await hasTailMarker(y1EarlyCard), true, 'Full local text tail must be readable on expand');

  // Viewing the foreground recall list marks today as seen (clears unread sidebar dot).
  await extWb.waitForFunction(
    () => !document.querySelector('[aria-label="个人时间轴，今天有回顾"]'),
    null,
    { timeout: 5000 },
  );
  await extWb.screenshot({ path: join(outDir, 'day-ext-recall.png') });

  // =========================================================================
  // 3. Year Filter, Jump to Month (查看当月), Cross-Month Navigation, Return Context & Dismiss Today
  // =========================================================================
  await filterRecallYear(extWb, cal.currentYear, cal.y2);
  await waitForOrderedMarkers(extRecallList, ['Y2_ONLY'], [cal.y2]);

  const jumpMonthBtn = extRecallList.getByRole('button', { name: '查看当月', exact: true }).first();
  await jumpMonthBtn.waitFor({ state: 'visible' });
  await jumpMonthBtn.click();

  // Monthly Timeline for Y2-MM must display BOTH Y2_ONLY (On-This-Day) and Y2_NEIGHBOR (same month other day),
  // while classifier-excluded repost/reply/foreign/DM entries remain completely absent.
  const monthOrder = (...sameDay) => cal.neighborDayNum < cal.dayNum
    ? ['Y2_NEIGHBOR', ...sameDay]
    : [...sameDay, 'Y2_NEIGHBOR'];
  await waitForOrderedMarkers(extWb.locator('main'), monthOrder('Y2_ONLY'));
  await extWb.screenshot({ path: join(outDir, 'day-ext-month.png') });

  // 3a. Continuous cross-month prepend/append loading ('加载上一月' / '加载下一月') keeps both months visible.
  const crossLoadBtn = extWb
    .locator('main')
    .getByRole('button', { name: cal.adjMonthDelta > 0 ? /加载下一月/ : /加载上一月/ })
    .first();
  await crossLoadBtn.waitFor({ state: 'visible' });
  await crossLoadBtn.click();
  await waitForOrderedMarkers(
    extWb.locator('main'),
    cal.adjMonthDelta > 0
      ? [...monthOrder('Y2_ONLY'), 'Y2_ADJMONTH']
      : ['Y2_ADJMONTH', ...monthOrder('Y2_ONLY')],
  );

  // 3b. Direct month picker jump ('跳转年月' + '跳转') replaces view with target month alone.
  const monthInput = extWb.getByLabel('跳转年月');
  await monthInput.waitFor({ state: 'visible' });
  await monthInput.fill(cal.adjMonthIso);
  await extWb.locator('main').getByRole('button', { name: '跳转', exact: true }).click();
  await waitForOrderedMarkers(extWb.locator('main'), ['Y2_ADJMONTH']);

  const returnRecallBtn = extWb.getByRole('button', { name: /返回那年今日/ }).first();
  await returnRecallBtn.waitFor({ state: 'visible' });
  await returnRecallBtn.click();

  // Returning from Month view preserves selected year filter Y2 and restores focus to '查看当月' (AC-F05-09).
  await waitForOrderedMarkers(await ensureRecallListOpen(extWb), ['Y2_ONLY']);
  await extWb.waitForFunction(
    () => document.activeElement?.textContent?.trim() === '查看当月',
    null,
    { timeout: 5000 },
  );
  await filterRecallYear(extWb, cal.currentYear, null);
  await waitForOrderedMarkers(
    await ensureRecallListOpen(extWb),
    ['Y1_EARLY', 'Y1_LATE', 'Y2_ONLY', 'Y3_T1', 'Y3_T2'],
  );

  // Dismiss today ('今天收起') and reopen ('重新查看').
  const dismissTodayBtn = extWb.getByRole('button', { name: /今天收起/ }).first();
  await dismissTodayBtn.waitFor({ state: 'visible' });
  await dismissTodayBtn.click();
  await extWb.getByText(/今天已收起|重新查看/).first().waitFor({ state: 'visible' });
  await ensureRecallListOpen(extWb);
  await waitForOrderedMarkers(
    extWb.getByTestId('recall-list').first(),
    ['Y1_EARLY', 'Y1_LATE', 'Y2_ONLY', 'Y3_T1', 'Y3_T2'],
  );

  // =========================================================================
  // 4. Offline Web Passive Increment + Short-Excerpt Non-Degradation + Partial Re-Import Non-Deletion
  // =========================================================================
  const setPassiveCollection = async checked => {
    await extWb.getByRole('button', { name: '回顾设置', exact: true }).click();
    const name = '网页被动收录本人新帖';
    await extWb.getByRole('switch', { name, checked: !checked }).click();
    await extWb.getByRole('switch', { name, checked }).waitFor({ state: 'visible' });
    await extWb.getByRole('button', { name: /返回那年今日/ }).click();
    await ensureRecallListOpen(extWb);
  };
  await setPassiveCollection(false);
  await xTab.goto('https://x.com/mori');
  await xTab.bringToFront();
  await xTab.locator('#passive-new').waitFor({ state: 'visible' });
  await extWb.bringToFront();
  await waitForOrderedMarkers(
    extWb.getByTestId('recall-list').first(),
    ['Y1_EARLY', 'Y1_LATE', 'Y2_ONLY', 'Y3_T1', 'Y3_T2'],
  );
  // Reactivate the existing tab through the invalidation port, without a reload or scrolling.
  await setPassiveCollection(true);
  await waitForOrderedMarkers(
    extWb.getByTestId('recall-list').first(),
    ['Y1_EARLY', 'Y1_LATE', 'Y2_ONLY', 'Y2_PASSIVE', 'Y3_T1', 'Y3_T2'],
    [cal.y1, cal.y2, cal.y3],
    9000,
  );
  const afterPassiveScan = await scanMarkersInScope(extWb.getByTestId('recall-list').first(), [
    cal.y1,
    cal.y2,
    cal.y3,
  ]);
  assert.equal(afterPassiveScan.hasArchiveBadge, true);
  assert.equal(afterPassiveScan.hasPassiveBadge, true);
  // Short folded web encounter on 9000000009 MUST NOT overwrite full archive text!
  const expandAgain = extWb
    .getByTestId('recall-list')
    .first()
    .getByRole('button', { name: /^展开$|展开全文/ })
    .first();
  if ((await expandAgain.count()) > 0 && (await expandAgain.isVisible())) {
    await expandAgain.click();
  }
  assert.equal(
    await hasTailMarker(extWb.getByTestId('recall-list').first()),
    true,
    'Passive folded excerpt must never degrade existing full archive text',
  );
  await xTab.goto('about:blank');

  // =========================================================================
  // 5. Cross-Partition Isolation (@alice), Cross-Account Mismatch Guard, Hide/Undo & Original-Post Preservation
  // =========================================================================
  // Import @alice archive into @alice partition via real UI.
  await extWb.goto(`chrome-extension://${chromeSession.extId}/workbench.html`);
  await openRecallEntry(extWb);
  await selectRecallPartitionByHandle(extWb, 'alice');
  await importArchiveThroughUi(extWb, archivePaths.aliceZipPath, 'alice');
  await waitForOrderedMarkers(await ensureRecallListOpen(extWb), ['B_SAME_ID'], [cal.y2]);

  // Switch back to @mori partition.
  await extWb.goto(`chrome-extension://${chromeSession.extId}/workbench.html`);
  await openRecallEntry(extWb);
  await selectRecallPartitionByHandle(extWb, 'mori');
  await waitForOrderedMarkers(
    await ensureRecallListOpen(extWb),
    ['Y1_EARLY', 'Y1_LATE', 'Y2_ONLY', 'Y2_PASSIVE', 'Y3_T1', 'Y3_T2'],
  );

  // Attempt importing @alice's archive into @mori -> MUST reject account mismatch with 0 B_SAME_ID contamination.
  const mismatchInput = await ensureRecallFilesInput(extWb);
  await mismatchInput.setInputFiles(archivePaths.aliceZipPath);
  const maybeImportBtn = extWb.getByTestId('recall-import');
  await extWb.getByText(/不一致，已拒绝导入/).waitFor({ timeout: 6000 });
  assert.equal(await maybeImportBtn.count(), 0);
  const afterMismatchAttempt = await scanMarkersInScope(extWb.locator('body'));
  assert.equal(
    afterMismatchAttempt.orderedKeys.includes('B_SAME_ID'),
    false,
    'Cross-account archive must never import into @mori partition',
  );

  // Filter to Y1, hide Y1_LATE ('1000000018') or filter to Y3/Y2: let's hide Y2_ONLY ('5000002024') first when Y2 has [Y2_ONLY, Y2_PASSIVE],
  // OR filter to Y2 and hide the first item (Y2_ONLY)!
  await ensureRecallListOpen(extWb);
  await filterRecallYear(extWb, cal.currentYear, cal.y2);
  await waitForOrderedMarkers(extWb.getByTestId('recall-list').first(), ['Y2_ONLY', 'Y2_PASSIVE']);
  await hideSingleVisiblePostInList(extWb);
  await waitForOrderedMarkers(extWb.getByTestId('recall-list').first(), ['Y2_PASSIVE']);

  // Immediate Undo ('撤销') restores Y2_ONLY right back into Y2!
  const undoBtn = extWb.getByRole('button', { name: /撤销/ }).first();
  await undoBtn.waitFor({ state: 'visible', timeout: 5000 });
  await undoBtn.click();
  await waitForOrderedMarkers(extWb.getByTestId('recall-list').first(), ['Y2_ONLY', 'Y2_PASSIVE']);

  // Hide Y2_ONLY again and verify:
  // (a) Full recall list removes ONLY Y2_ONLY -> ['Y1_EARLY', 'Y1_LATE', 'Y2_PASSIVE', 'Y3_T1', 'Y3_T2']
  // (b) Original post Y2_ONLY is UNAFFECTED in normal Monthly Timeline (Y2-MM still has Y2_ONLY, Y2_PASSIVE, Y2_NEIGHBOR!)
  // (c) Same postId '5000002024' in @alice partition is UNAFFECTED!
  await hideSingleVisiblePostInList(extWb);
  await waitForOrderedMarkers(extWb.getByTestId('recall-list').first(), ['Y2_PASSIVE']);
  const jumpAfterHide = extWb
    .getByTestId('recall-list')
    .first()
    .getByRole('button', { name: /查看当月/ })
    .first();
  await jumpAfterHide.click();
  await waitForOrderedMarkers(extWb.locator('main'), monthOrder('Y2_ONLY', 'Y2_PASSIVE'));

  const backFromMonthBtn = extWb.getByRole('button', { name: /返回那年今日/ }).first();
  await backFromMonthBtn.click();
  await filterRecallYear(extWb, cal.currentYear, null);
  await waitForOrderedMarkers(
    await ensureRecallListOpen(extWb),
    ['Y1_EARLY', 'Y1_LATE', 'Y2_PASSIVE', 'Y3_T1', 'Y3_T2'],
  );

  // Re-import older partial archive (moriSubsetZip): must preserve Y1 posts, Y2_PASSIVE, Y3_T2, AND hidden state on Y2_ONLY!
  await importArchiveThroughUi(extWb, archivePaths.moriSubsetZipPath, 'mori');
  await waitForOrderedMarkers(
    await ensureRecallListOpen(extWb),
    ['Y1_EARLY', 'Y1_LATE', 'Y2_PASSIVE', 'Y3_T1', 'Y3_T2'],
  );

  // Verify @alice partition's same-ID post '5000002024' (B_SAME_ID) is still untouched.
  await extWb.goto(`chrome-extension://${chromeSession.extId}/workbench.html`);
  await openRecallEntry(extWb);
  await selectRecallPartitionByHandle(extWb, 'alice');
  await waitForOrderedMarkers(await ensureRecallListOpen(extWb), ['B_SAME_ID']);

  // Verify zero notification permission was requested during all standalone extension operations.
  const notifPermBeforeRestart = await extWb.evaluate(
    () => new Promise(res => chrome.permissions.contains({ permissions: ['notifications'] }, res)),
  );
  assert.equal(notifPermBeforeRestart, false, 'Reading/importing/hiding must never request notification permission');

  // =========================================================================
  // 6. Full Chrome Browser Restart (No X Tab Open) -> Persist Hidden State & Restore via recall-hidden
  // =========================================================================
  await chromeSession.context.close();
  chromeSession = undefined;

  // Launch Electron Local Core now and register Native Messaging host on restarted Chrome so we verify
  // standalone IDB persistence first and then transition smoothly into Desktop SHARED_SQLITE persistence!
  desktopSession = await launchIsolatedDesktop();
  chromeSession = await launchIsolatedChrome({ withHost: true });

  // Open Extension Workbench with NO https://x.com tab open at all!
  extWb = await chromeSession.context.newPage();
  await extWb.setViewportSize({ width: 1120, height: 760 });
  await extWb.goto(`chrome-extension://${chromeSession.extId}/workbench.html`);
  await openRecallEntry(extWb);

  // Partition gate must appear again after restart (no cached partition auto-leak).
  await extWb.getByTestId('recall-partition').first().waitFor({ state: 'visible' });
  assert.deepEqual((await scanMarkersInScope(extWb.locator('body'))).orderedKeys, []);
  await selectRecallPartitionByHandle(extWb, 'mori');

  await waitForOrderedMarkers(
    await ensureRecallListOpen(extWb),
    ['Y1_EARLY', 'Y1_LATE', 'Y2_PASSIVE', 'Y3_T1', 'Y3_T2'],
  );

  // Open hidden manager (recall-hidden), capture sanitized screenshot, restore Y2_ONLY (recall-restore),
  // confirm all 6 posts are visible, then hide Y2_ONLY again to carry non-default recall state into migration.
  await openHiddenManagerAndRestoreFirst(extWb, join(outDir, 'day-ext-hidden.png'));
  await waitForOrderedMarkers(
    await ensureRecallListOpen(extWb),
    ['Y1_EARLY', 'Y1_LATE', 'Y2_ONLY', 'Y2_PASSIVE', 'Y3_T1', 'Y3_T2'],
  );

  await filterRecallYear(extWb, cal.currentYear, cal.y2);
  await waitForOrderedMarkers(extWb.getByTestId('recall-list').first(), ['Y2_ONLY', 'Y2_PASSIVE']);
  await hideSingleVisiblePostInList(extWb);
  await filterRecallYear(extWb, cal.currentYear, null);
  await waitForOrderedMarkers(
    await ensureRecallListOpen(extWb),
    ['Y1_EARLY', 'Y1_LATE', 'Y2_PASSIVE', 'Y3_T1', 'Y3_T2'],
  );

  // =========================================================================
  // 7. Pair & Migrate @mori and @alice to Desktop Local Core (SHARED_SQLITE), Then Quit Chrome Completely
  // =========================================================================
  const pairXTab = chromeSession.context.pages()[0];
  await pairXTab.goto('https://x.com/home');
  await pairXTab.bringToFront();

  const pairPopup = await chromeSession.context.newPage();
  await pairPopup.goto(`chrome-extension://${chromeSession.extId}/popup.html`);
  await pairPopup.getByText('@mori', { exact: true }).waitFor();
  await extWb.close();
  const pairWbPromise = chromeSession.context.waitForEvent('page');
  await pairPopup.getByRole('button', { name: /打开工作台/ }).click();
  extWb = await pairWbPromise;
  await extWb.setViewportSize({ width: 1120, height: 760 });


  async function pairAndMigrate(page, handle) {
    await page.getByRole('button', { name: '设置与存储' }).click();
    const select = page.getByRole('combobox', { name: '资料库选择' });
    await page.waitForFunction(handle => {
      const sel = document.querySelector('select[aria-label="资料库选择"]');
      return sel && !sel.disabled && [...sel.options].some(o => o.value && o.text.includes('@' + handle));
    }, handle, { timeout: 6000 });
    const id = await select.evaluate((sel, h) => [...sel.options].find(o => o.text.includes('@' + h))?.value, handle);
    assert.ok(id);
    if ((await select.inputValue()) !== id) await select.selectOption(id);
    await page.getByRole('textbox', { name: '浏览器配置名称' }).fill('Recall Isolation Chrome');
    await page.getByRole('button', { name: '连接桌面', exact: true }).click();
    await page.getByText(/已配对/).waitFor({ timeout: 6000 });
    await page.getByTestId('xh-pairing-grant-recall').click();
    await page.getByText(/已在桌面确认.*回顾管理/).waitFor({ timeout: 6000 });
    await page.getByRole('button', { name: '切换到桌面共享' }).click();
    const confirm = page.getByRole('region', { name: '首次切换到桌面共享确认' });
    await confirm.getByRole('button', { name: '确认切换到桌面共享' }).click();
    await page.getByText(/已迁移至桌面共享库/).waitFor({ timeout: 6000 });
    return id;
  }

  const moriPartId = await pairAndMigrate(extWb, 'mori');
  // Also pair & migrate @alice so Desktop has 2 shared partitions (@mori & @alice) to enforce partition gate & isolation!
  await pairXTab.goto('https://x.com/home?as=alice');
  await pairXTab.bringToFront();
  await pairPopup.reload();
  await pairPopup.getByText('@alice', { exact: true }).waitFor();
  await extWb.close();
  const alicePairWbPromise = chromeSession.context.waitForEvent('page');
  await pairPopup.getByRole('button', { name: /打开工作台/ }).click();
  extWb = await alicePairWbPromise;
  const alicePartId = await pairAndMigrate(extWb, 'alice');
  assert.notEqual(alicePartId, moriPartId);

  // Quit Chrome completely so all subsequent Desktop assertions prove 100% offline SQLite persistence!
  await chromeSession.context.close();
  chromeSession = undefined;

  // =========================================================================
  // 8. Offline Desktop Workbench & Quick Palette Verification + Desktop Restart Persistence
  // =========================================================================
  let { workbench: deskWb } = desktopSession;

  // Verify Quick Palette local command '那年今日' routes to Workbench without leaking recall post prose in Palette.
  await deskWb.evaluate(id => window.xhelperDesktop.selectPartition(id), moriPartId);
  await deskWb.evaluate(() => window.xhelperDesktop.summonPalette('ipc_test'));
  const palette = await findDesktopWindow(desktopSession.app, 'palette');
  await palette.waitForLoadState('domcontentloaded');
  const paletteInput = palette.locator('input[data-xh-search-input="true"]');
  await paletteInput.waitFor({ state: 'visible' });
  await paletteInput.fill('那年今日');
  await palette.getByRole('option', { name: /那年今日/ }).first().waitFor({ state: 'visible', timeout: 5000 });
  assert.deepEqual(
    (await scanMarkersInScope(palette.locator('body'))).orderedKeys,
    [],
    'Quick Palette command match must not leak recall post prose',
  );
  await paletteInput.press('Enter');

  // Open RecallWorkbench on Desktop, enforce multi-partition selection gate, and verify migrated @mori state.
  await openRecallEntry(deskWb);
  if ((await deskWb.getByTestId('recall-partition').count()) > 0) {
    assert.deepEqual((await scanMarkersInScope(deskWb.locator('body'))).orderedKeys, []);
    await selectRecallPartitionByHandle(deskWb, 'mori');
  }

  const deskRecallList = await ensureRecallListOpen(deskWb);
  await waitForOrderedMarkers(
    deskRecallList,
    ['Y1_EARLY', 'Y1_LATE', 'Y2_PASSIVE', 'Y3_T1', 'Y3_T2'],
    [cal.y1, cal.y2, cal.y3],
  );

  // Restore Y2_ONLY on Desktop via recall-hidden -> recall-restore, verify all 6 items, and verify Month jump on Desktop.
  await openHiddenManagerAndRestoreFirst(deskWb, null);
  await waitForOrderedMarkers(
    await ensureRecallListOpen(deskWb),
    ['Y1_EARLY', 'Y1_LATE', 'Y2_ONLY', 'Y2_PASSIVE', 'Y3_T1', 'Y3_T2'],
  );

  await filterRecallYear(deskWb, cal.currentYear, cal.y2);
  await waitForOrderedMarkers(deskWb.getByTestId('recall-list').first(), ['Y2_ONLY', 'Y2_PASSIVE']);
  await deskWb
    .getByTestId('recall-list')
    .first()
    .getByRole('button', { name: '查看当月', exact: true })
    .first()
    .click();
  await waitForOrderedMarkers(deskWb.locator('main'), monthOrder('Y2_ONLY', 'Y2_PASSIVE'));
  await deskWb.getByRole('button', { name: /返回那年今日/ }).first().click();
  await filterRecallYear(deskWb, cal.currentYear, null);
  await waitForOrderedMarkers(
    await ensureRecallListOpen(deskWb),
    ['Y1_EARLY', 'Y1_LATE', 'Y2_ONLY', 'Y2_PASSIVE', 'Y3_T1', 'Y3_T2'],
  );
  await deskWb.screenshot({ path: join(outDir, 'day-desktop-recall.png') });

  // Switch Desktop to dark theme, hide Y1_EARLY ('9000000009') on Desktop, and capture dark-theme screenshot.
  await deskWb.evaluate(() => window.xhelperDesktop.setTheme('dark'));
  await filterRecallYear(deskWb, cal.currentYear, cal.y1);
  await waitForOrderedMarkers(deskWb.getByTestId('recall-list').first(), ['Y1_EARLY', 'Y1_LATE']);
  await hideSingleVisiblePostInList(deskWb);
  await waitForOrderedMarkers(deskWb.getByTestId('recall-list').first(), ['Y1_LATE']);
  await filterRecallYear(deskWb, cal.currentYear, null);
  await waitForOrderedMarkers(
    await ensureRecallListOpen(deskWb),
    ['Y1_LATE', 'Y2_ONLY', 'Y2_PASSIVE', 'Y3_T1', 'Y3_T2'],
  );
  await deskWb.screenshot({ path: join(outDir, 'day-desktop-recall-dark.png') });

  // Restart Electron completely on the same userData directory and verify SQLite persistence & original post intactness.
  await desktopSession.app.close();
  desktopSession = undefined;

  desktopSession = await launchIsolatedDesktop();
  deskWb = desktopSession.workbench;
  await openRecallEntry(deskWb);
  await selectRecallPartitionByHandle(deskWb, 'mori');
  await waitForOrderedMarkers(
    await ensureRecallListOpen(deskWb),
    ['Y1_LATE', 'Y2_ONLY', 'Y2_PASSIVE', 'Y3_T1', 'Y3_T2'],
  );

  // Hidden recall post Y1_EARLY ('9000000009') MUST remain intact in normal timeline search ("原贴不受影响").
  const timelineSearchCheck = await deskWb.evaluate(async id => {
    await window.xhelperDesktop.selectPartition(id);
    const res = await window.xhelperDesktop.searchPartition({
      partitionId: id,
      query: '实时调度基线整理',
      querySeq: 501,
      scope: 'timeline',
    });
    return (res.items ?? []).map(item => item.postId);
  }, moriPartId);
  assert.equal(
    timelineSearchCheck.includes('9000000009'),
    true,
    'Hiding a post from On-This-Day recall must never delete or hide the original timeline post',
  );

  // Restore Y1_EARLY on restarted Desktop and verify @alice partition isolation on Desktop too.
  await openRecallEntry(deskWb);
  if ((await deskWb.getByTestId('recall-partition').count()) > 0) {
    await selectRecallPartitionByHandle(deskWb, 'mori');
  }
  await openHiddenManagerAndRestoreFirst(deskWb, null);
  await waitForOrderedMarkers(
    await ensureRecallListOpen(deskWb),
    ['Y1_EARLY', 'Y1_LATE', 'Y2_ONLY', 'Y2_PASSIVE', 'Y3_T1', 'Y3_T2'],
  );

  // Carry a different hidden set back across the epoch change. The sealed, pre-migration
  // IDB snapshot hid Y2_ONLY. A stale restore would show the wrong post after Chrome restarts.
  await hideSingleVisiblePostInList(deskWb);
  const finalIds = ['Y1_LATE', 'Y2_ONLY', 'Y2_PASSIVE', 'Y3_T1', 'Y3_T2'];
  await waitForOrderedMarkers(await ensureRecallListOpen(deskWb), finalIds);
  await selectRecallPartitionByHandle(deskWb, 'alice');
  await waitForOrderedMarkers(await ensureRecallListOpen(deskWb), ['B_SAME_ID']);

  chromeSession = await launchIsolatedChrome({ withHost: true });
  // Storage switches require a workbench bound to an active X tab.
  const source = chromeSession.context.pages()[0];
  await source.goto('https://x.com/home');
  await source.bringToFront();
  const popupBack = await chromeSession.context.newPage();
  await popupBack.goto(`chrome-extension://${chromeSession.extId}/popup.html`);
  await popupBack.getByText('@mori', { exact: true }).waitFor();
  const wbBack = chromeSession.context.waitForEvent('page');
  await popupBack.getByRole('button', { name: /打开工作台/ }).click();
  const back = await wbBack;
  await back.getByRole('button', { name: '设置与存储' }).click();
  const target = back.getByRole('combobox', { name: '资料库选择' });
  await target.selectOption(moriPartId);
  await back.getByRole('button', { name: '导回浏览器本地存储' }).click();
  await back.getByText(/已回迁至扩展/).waitFor();
  await desktopSession.app.close();
  desktopSession = undefined;
  await source.close();
  await popupBack.close();
  await back.goto(`chrome-extension://${chromeSession.extId}/workbench.html`);
  await openRecallEntry(back);
  await selectRecallPartitionByHandle(back, 'mori');
  await waitForOrderedMarkers(await ensureRecallListOpen(back), finalIds);
  await openHiddenManagerAndRestoreFirst(back, null);
  await waitForOrderedMarkers(await ensureRecallListOpen(back),
    ['Y1_EARLY', 'Y1_LATE', 'Y2_ONLY', 'Y2_PASSIVE', 'Y3_T1', 'Y3_T2']);
  assert.equal(await back.evaluate(() => chrome.permissions.contains({ permissions: ['notifications'] })), false);
  console.log('PASS recall reverse migration, desktop offline, current hidden set and local restore');

  // A month can contain more than the first ten pages. Verify the visible UI, including
  // immediate pagination after import and the focus anchor beyond page 25.
  const largePath = join(archivesDir, 'dense-month.zip');
  const rows = Array.from({ length: 525 }, (_, i) => ({
    tweet: {
      id_str: String(10000000000 + i),
      created_at: formatTwitterCreatedAt(cal.y1, cal.monthNum, cal.dayNum, 13, 0, 0, cal.tzOffsetToken),
      full_text: '离线连续阅读样本 ' + i,
      entities: { user_mentions: [], urls: [] },
    },
  }));
  await writeFile(largePath, buildZipBuffer([
    { name: 'data/account.js', content: makeAccountJs(OWNER_MORI_ID, 'mori', 'Mori') },
    { name: 'data/tweets.js', content: 'window.YTD.tweets.part0 = ' + JSON.stringify(rows) + ';' },
  ]));
  await importArchiveThroughUi(back, largePath, 'mori');
  const cards = back.getByTestId('recall-list').locator('article[data-post-id]');
  for (let n = 20; n <= 520; n += 20) {
    await cards.nth(n - 1).waitFor();
    await back.getByRole('button', { name: '加载更多', exact: true }).click();
  }
  await cards.nth(530).waitFor();
  const ordered = await cards.evaluateAll(nodes => nodes.map(node => node.dataset.postId));
  assert.equal(ordered.length, 531);
  assert.equal(new Set(ordered).size, 531);
  const deepId = ordered[513];
  await cards.nth(513).getByRole('button', { name: '查看当月', exact: true }).click();
  const inMonth = back.locator('[data-month-anchor^="post:"]');
  await inMonth.nth(526).waitFor({ timeout: 15000 });
  const monthIds = await inMonth.evaluateAll(nodes => nodes.map(node => node.dataset.postId));
  assert.deepEqual(monthIds, ordered.slice(0, 527));
  await back.getByRole('button', { name: /返回那年今日/ }).first().click();
  await back.waitForFunction(id => {
    const card = document.activeElement?.closest('article[data-post-id]');
    if (!card || card.dataset.postId !== id) return false;
    const rect = document.activeElement.getBoundingClientRect();
    return rect.top >= 0 && rect.bottom <= innerHeight;
  }, deepId, { timeout: 15000 });
  console.log('PASS recall UI 531 distinct posts, complete month and deep keyboard focus restoration');

  assert.deepEqual(pageErrors, []);
  assert.deepEqual(unexpectedExternalRequests, []);
  console.log(
    `PASS · F05 offline E2E (${cal.timeZone} ${cal.todayIso}): UI partition gate, multi-part ZIP archive import, cross-year/time/thread ordering, month jump, passive non-degradation, hide/undo/restore, Chrome & Desktop restarts, original post preserved`,
  );
} finally {
  await chromeSession?.context.close();
  await desktopSession?.app.close();
  await rm(root, { recursive: true, force: true });
}
