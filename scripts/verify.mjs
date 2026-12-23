// 自动化验收：启动本地静态服务 + Edge 无头浏览器，通过 CDP 跑核心交互检查
// 用法：node scripts/verify.mjs [--keep]
// 退出码 0 表示全部通过，1 表示存在失败项

import { readFile, rm, mkdir, readdir } from 'node:fs/promises';
import { existsSync, rmSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { profileDir, killBrowserTree } from './profile-dir.mjs';
import { assertFlags, envNumber, envChromePath } from './args.mjs';
import { startStaticServer } from './static-server.mjs';
import { acquireBrowserLock } from './browser-lock.mjs';


// 参数校验先于一切：拼错的开关不能被当成「没传」（见 scripts/args.mjs）
assertFlags({ flags: ['--keep'] });
const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 8788;
const CDP_PORT = 9334;
const KEEP = process.argv.includes('--keep');

// 浏览器候选：优先级 CHROME_PATH 环境变量 > Windows Edge/Chrome > Linux Chrome/Chromium
// CI（ubuntu-latest）通过 CHROME_PATH 指向 actions/setup-chrome 安装的浏览器
const EDGE_CANDIDATES = [
  envChromePath(),
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
].filter(Boolean);

;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findBrowser() {
  const found = EDGE_CANDIDATES.find((p) => existsSync(p));
  if (!found) throw new Error('未找到 Edge/Chrome，可执行文件不存在');
  return found;
}

async function getDebugPage() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json`);
      const pages = await res.json();
      const page = pages.find((t) => t.type === 'page' && String(t.url).includes(`:${PORT}`));
      if (page && page.webSocketDebuggerUrl) return page;
    } catch {}
    await sleep(250);
  }
  throw new Error('无法连接到浏览器调试端口');
}

function createCdp(ws) {
  let seq = 0;
  const pending = new Map();
  const events = [];
  // 实时事件钩子：Fetch.requestPaused 这类必须"立刻回包"的事件不能等轮询
  const listeners = [];

  // CDP 请求超时：CI 慢网络/页面脚本挂起时避免永久等待
  const TIMEOUT_MS = 60000;
  function rejectAll(reason) {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    pending.clear();
  }
  // 连接中断时把所有在途请求 reject，避免 Promise 永不 settle
  ws.onclose = () => rejectAll('CDP 连接已关闭');
  ws.onerror = () => rejectAll('CDP 连接出错');

  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      clearTimeout(entry.timer);
      pending.delete(msg.id);
      entry.resolve(msg);
      return;
    }
    if (msg.method) events.push(msg);
    if (msg.method) listeners.forEach((fn) => { try { fn(msg); } catch {} });
  };

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP ${method} 超时（${TIMEOUT_MS}ms）`));
      }, TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });

  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.result?.exceptionDetails) {
      throw new Error('页面脚本异常：' + JSON.stringify(res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text));
    }
    return res.result?.result?.value;
  };

  return { send, evaluate, events, listeners };
}

// 看门狗在模块作用域，拿不到 main 里的局部变量；由 main 注册清理动作，
// 超时触发时也能杀浏览器树/关 server/删 profile（否则下一轮会连到旧实例）。
let emergencyCleanup = null;

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail === undefined ? '' : detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`);
}

async function main() {
  const browser = findBrowser();
  // 每次运行用独立 profile：固定目录名会在上一轮浏览器尚未完全退出时互相争抢，
  // 表现为启动阶段直接 EBUSY: ... anime-verify-profile\Functional SAN Data（实测连跑必现）。
  const profile = profileDir('verify-' + process.pid + '-' + Date.now());
  await rm(profile, { recursive: true, force: true });

  const server = await startStaticServer(ROOT, PORT);
  let child = null;
  let ws = null;

  emergencyCleanup = () => {
    try { ws?.close(); } catch {}
    try { killBrowserTree(child, profile); } catch {}
    try { server.close(); } catch {}
    if (!KEEP) { try { rmSync(profile, { recursive: true, force: true }); } catch {} }
  };

  try {
await acquireBrowserLock({ label: 'verify' });
    // 固定调试端口被残留浏览器占用时，新实例会静默退出，脚本连到旧页面上跑
    // 完整套——结果来源不明。先探测再 spawn。
    const portBusy = await fetch(`http://127.0.0.1:${CDP_PORT}/json`).then(() => true).catch(() => false);
    if (portBusy) {
      throw new Error(`调试端口 ${CDP_PORT} 已被占用（可能有残留浏览器），请关闭后重试`);
    }
    child = spawn(
      browser,
      [
        '--headless=new',
        '--disable-gpu',
        '--hide-scrollbars',
        '--no-first-run',
        // 扩展必须禁用：即便用全新 profile，Windows 上的 Edge 仍会加载内置组件扩展，
        // 它们注入的 content script 会抛「listener indicated an asynchronous response …
        // message channel closed」，被「交互过程无新增 JS 异常」误判成页面缺陷。
        '--disable-extensions',
        '--disable-component-extensions-with-background-pages',
        ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
        `--remote-debugging-port=${CDP_PORT}`,
        `--user-data-dir=${profile}`,
        '--window-size=1440,1100',
        `http://127.0.0.1:${PORT}/`,
      ],
      { stdio: 'ignore' },
    );

    const page = await getDebugPage();
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = reject;
    });

    const cdp = createCdp(ws);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    // headless 下 document.activeElement 会受窗口焦点影响；开启焦点仿真后，
    // 焦点类断言（如「跳转链接把焦点移到列表」）不再随窗口态假红。
    try { await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }); } catch {}

    // 页面已在启动参数里加载过一次，接入前的异常 CDP 不会重放。清空已收集事件并
    // 主动 reload 一次，让「无 JS 异常」覆盖一个确定的加载窗口（不动启动顺序，
    // about:blank→navigate 方案在 CI/本机各回归过一次，已放弃）。
    cdp.events.length = 0;
    await cdp.send('Page.reload');

    // 下载一律收进项目内：导出类用例若漏了 stub，文件也只落 .loop/tmp/verify-dl，
    // 不会再写进用户 Downloads。末尾「真下载」用例会重设同一个目录。
    const earlyDlDir = path.join(ROOT, '.loop', 'tmp', 'verify-dl');
    await mkdir(earlyDlDir, { recursive: true });
    try {
      await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: earlyDlDir })
        .catch(async () => { await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: earlyDlDir }); });
    } catch (err) {
      console.log(`提示：设置下载目录失败（导出用例可能落到默认下载目录）: ${err && err.message ? err.message : err}`);
    }

    // 每次刷新后等待完整数据补齐，避免分层加载影响后续断言
    const sendRaw = cdp.send;
    cdp.send = async (method, params = {}) => {
      const res = await sendRaw(method, params);
      if (method === 'Page.reload') {
        for (let i = 0; i < 80; i += 1) {
          try {
            if (await cdp.evaluate('window.__FULL_DATA_READY === true')) break;
          } catch {}
          await sleep(100);
        }
      }
      return res;
    };

    // 默认入口在本版改为「我的番剧」（产品变更，初始 aria-pressed 已随之互换）。
    // 本套件其余断言均基于「本季番组表」的七栏 .row，故首屏先切回 season 建立基线。
    // 首载 URL 由 spawn 固定为根、无预备就绪等待，点击可能早于监听挂载，故重试点击直到 season 生效。
    let cards = 0;
    for (let i = 0; i < 120; i += 1) {
      try {
        await cdp.evaluate(`(() => {
          const b = document.querySelector('.navitem[data-tab="season"]');
          if (b && b.getAttribute('aria-pressed') !== 'true') b.click();
        })()`).catch(() => {});
        cards = await cdp.evaluate("document.querySelectorAll('#schedule .row').length").catch(() => 0);
        if (cards > 0) break;
      } catch {}
      await sleep(200);
    }

    // 首屏只加载最近一年，完整数据应在首屏之后补齐
    let fullReady = false;
    for (let i = 0; i < 60; i += 1) {
      try {
        fullReady = await cdp.evaluate('window.__FULL_DATA_READY === true');
        if (fullReady) break;
      } catch {}
      await sleep(200);
    }
    check('完整数据在首屏后补齐', fullReady === true);

    const pyReady = await cdp.evaluate("!!(window.ANIME_DATA || []).find((x) => x.py)");
    check('完整数据包含拼音首字母字段', pyReady === true);

    const jsErrors = cdp.events.filter(
      (e) =>
        e.method === 'Runtime.exceptionThrown' ||
        (e.method === 'Runtime.consoleAPICalled' && e.params?.type === 'error'),
    );

    check('页面渲染出番剧条目', cards > 0, `${cards} 条`);
    check('无 JS 异常', jsErrors.length === 0, jsErrors.length ? jsErrors[0].method : '');

    const resultbar = await cdp.evaluate("document.getElementById('resultbar').textContent");
    check('结果栏显示当前季度统计', /\d+/.test(resultbar), resultbar.trim());

    const dataStamp = await cdp.evaluate("document.getElementById('dataUpdated').textContent");
    check('页脚显示数据更新时间', /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(dataStamp), dataStamp);

    // 视图下拉（grid/list/board/calendar）已随改版移除：番组表固定七栏，列表固定 .row 行。
    // 对应断言一并删除，不留「断言一个不存在的功能」的假绿。

    // 离线提示条：断网显示，恢复后自动收起并轻提示
    const offlineInfo = await cdp.evaluate(`(() => {
      const bar = document.getElementById('offlineBar');
      const initial = bar.hidden;
      window.dispatchEvent(new Event('offline'));
      const shown = !bar.hidden;
      window.dispatchEvent(new Event('online'));
      const restored = bar.hidden;
      const toastMsg = document.getElementById('toast').textContent;
      document.getElementById('toast').classList.remove('show');
      return [initial, shown, restored, /网络已恢复/.test(toastMsg)].join('|');
    })()`);
    check('离线提示条随网络状态显示与恢复', offlineInfo === 'true|true|true|true', offlineInfo);

    const firstTitle = await cdp.evaluate("document.querySelector('#schedule .row .row-title')?.textContent || ''");
    const firstId = await cdp.evaluate("document.querySelector('#schedule .row')?.dataset.id || ''");
    await cdp.evaluate("document.querySelector('#schedule .row .row-link').click()");
    await sleep(400);

    const detailInfo = await cdp.evaluate(`(() => {
      const panel = document.getElementById('program');
      return [
        panel.hidden ? 'closed' : 'open',
        document.getElementById('modalTitle').textContent,
        document.getElementById('detailLink').getAttribute('href'),
        document.querySelectorAll('#detailMeta .chip').length,
        document.getElementById('detailToggle').textContent,
      ].join('|');
    })()`);
    {
      const [panelState, panelTitle, panelLink, panelChips, panelToggle] = detailInfo.split('|');
      check(
        '点击条目打开节目单',
        panelState === 'open' && panelTitle === firstTitle &&
          panelLink === `https://bgm.tv/subject/${firstId}` &&
          Number(panelChips) >= 6 && panelToggle === '加入 · 我的番剧',
        detailInfo,
      );
    }

    await cdp.evaluate("document.getElementById('detailToggle').click()");
    await sleep(400);

    // 番组表的行是只读的（没有工具条），收藏状态靠行内的 .mark 标记体现
    const marked = await cdp.evaluate(
      `document.querySelectorAll('#schedule .row[data-id="' + ${JSON.stringify(firstId)} + '"] .mark').length`,
    );
    const stored = await cdp.evaluate("Object.keys(JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}')).length");
    const toastText = await cdp.evaluate("document.getElementById('toast').textContent");
    check('节目单可加入我的番剧', marked === 1 && stored === 1, `marked=${marked} stored=${stored}`);
    check('加入后有提示反馈', /已加入/.test(toastText), toastText);

    await cdp.evaluate("document.querySelector('.navitem[data-tab=\"mine\"]').click()");
    await sleep(400);
    const mineRows = await cdp.evaluate("document.querySelectorAll('#grid .row').length");
    const mineCount = await cdp.evaluate("document.getElementById('mineCount').textContent");
    check('我的番剧页显示已加入条目', mineRows === 1 && String(mineCount) === '1', `rows=${mineRows} count=${mineCount}`);

    // 备份提示：有收藏且从未导出时，明确提示尚未备份
    const backupInit = await cdp.evaluate(`(() => {
      const el = document.getElementById('backupHint');
      return [
        localStorage.getItem('yuc_backup_v1') === null ? 'none' : 'set',
        el.textContent,
        !el.hidden && el.offsetParent !== null ? 'shown' : 'hidden',
      ].join('|');
    })()`);
    check('有收藏时提示尚未备份', backupInit === 'none|尚未备份|shown', backupInit);

    await cdp.evaluate("document.querySelector('.navitem[data-tab=\"all\"]').click()");
    await sleep(300);

    // 全库检索页应沿用追番状态标记。先按标题精确搜出这一条：
    // 全库默认按评分排序，不搜的话它很可能落在首屏 240 条之外。
    const allTabBadge = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const input = document.getElementById('search');
      input.value = ${JSON.stringify(firstTitle)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(500);
      const row = document.querySelector('#grid .row[data-id="' + ${JSON.stringify(firstId)} + '"]');
      // R6：全库检索行的收藏状态改由行尾 chip 承担（不再输出 .mark，避免双表达）。
      // 已收藏态是 .quickwant.on，状态词仍在 aria-label / title 里，这里取它证明「已收藏=想看」。
      const chip = row ? row.querySelector('.quickwant.on') : null;
      const badge = chip && /想看/.test(chip.getAttribute('aria-label') || '') ? '想看' : (chip ? 'chip' : '');
      const pressed = document.querySelector('.navitem[data-tab="all"]').getAttribute('aria-pressed');
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(400);
      return [pressed, badge].join('|');
    })()`);
    check('全库检索页显示已收藏状态标记', allTabBadge === 'true|想看', allTabBadge);

    // 行内工具条只存在于「我的番剧」：番组表与全库检索的行是只读的，
    // 那边只能打开节目单再加入。移出后用撤销恢复，保持后续断言的初始状态。
    const rowToggle = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const closeBtn = document.getElementById('modalClose');
      if (!document.getElementById('program').hidden) closeBtn.click();
      await wait(200);
      document.querySelector('.navitem[data-tab="mine"]').click();
      await wait(300);
      const row = document.querySelector('#grid .row[data-id="' + ${JSON.stringify(firstId)} + '"]');
      if (!row) return 'no-row';
      const labelBefore = row.querySelector('[data-act="toggle"]').textContent;
      row.querySelector('[data-act="toggle"]').click();
      await wait(250);
      const storedAfter = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
      const gone = !document.querySelector('#grid .row[data-id="' + ${JSON.stringify(firstId)} + '"]');
      const panelClosed = document.getElementById('program').hidden;
      document.getElementById('toastAct').click();
      await wait(250);
      const storedBack = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
      const back = !!document.querySelector('#grid .row[data-id="' + ${JSON.stringify(firstId)} + '"]');
      document.querySelector('.navitem[data-tab="all"]').click();
      await wait(300);
      return [
        labelBefore,
        !storedAfter[${JSON.stringify(firstId)}],
        gone,
        panelClosed,
        !!storedBack[${JSON.stringify(firstId)}],
        back,
      ].join('|');
    })()`);
    check('我的番剧行内可直接移出并撤销恢复', rowToggle === '移出|true|true|true|true|true', rowToggle);

    // 搜索：用首条目标题的前两个字做查询
    const keyword = String(firstTitle).slice(0, 2);
    await cdp.evaluate(`(() => {
      const input = document.getElementById('search');
      input.value = ${JSON.stringify(keyword)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(500);
    const searchCards = await cdp.evaluate("document.querySelectorAll('#grid .row').length");
    check('全库搜索有结果', searchCards > 0, `关键词「${keyword}」→ ${searchCards} 条`);

    // 精确命中应排在最前
    await cdp.evaluate(`(() => {
      const input = document.getElementById('search');
      input.value = ${JSON.stringify(firstTitle)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(500);
    const exactFirst = await cdp.evaluate("document.querySelector('#grid .row .row-title')?.textContent || ''");
    check('搜索精确匹配排在最前', exactFirst === firstTitle, `首条「${exactFirst}」`);

    // 搜索关键词在标题中高亮
    const markText = await cdp.evaluate(
      "document.querySelector('#grid .row .row-title mark')?.textContent || ''",
    );
    check('搜索关键词在条目标题高亮', markText === firstTitle, `mark=${markText}`);

    await cdp.evaluate("document.querySelector('#grid .row .row-link').click()");
    await sleep(400);
    const detailMark = await cdp.evaluate(
      "document.querySelector('#modalTitle mark')?.textContent || ''",
    );
    check('详情标题同样高亮关键词', detailMark === firstTitle, `mark=${detailMark}`);
    await cdp.evaluate("document.getElementById('modalClose').click()");
    await sleep(300);

    // 搜索历史：回车提交后写入 localStorage
    await cdp.evaluate(`(() => {
      const input = document.getElementById('search');
      input.focus();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      return true;
    })()`);
    await sleep(250);
    const histStored = await cdp.evaluate(
      "JSON.parse(localStorage.getItem('yuc_search_hist_v1') || '[]')",
    );
    check(
      '搜索提交后写入历史',
      Array.isArray(histStored) && histStored[0] === firstTitle,
      JSON.stringify(histStored),
    );

    // 搜索历史单条删除：只移除点击的那条，其余与存储同步保留
    await cdp.evaluate(`(() => {
      const input = document.getElementById('search');
      input.value = '第二条历史';
      input.dispatchEvent(new Event('change', { bubbles: true }));
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
      return true;
    })()`);
    await sleep(400);
    const histDelInfo = await cdp.evaluate(`(() => {
      const box = document.getElementById('searchHist');
      const before = box.querySelectorAll('.hchip').length;
      const btn = box.querySelector('.hdel');
      if (!btn) return 'no-del';
      const label = btn.getAttribute('aria-label');
      // aria-label 现在带上被删的那条词（几个「×」读起来一样，读屏分不清删哪条）：
      // 断言改为「与同组的那个 .hchip 文案对得上」——必须在点击前读，点完列表就重绘了。
      const firstChip = box.querySelector('.hchip');
      btn.click();
      const after = box.querySelectorAll('.hchip').length;
      const stored = JSON.parse(localStorage.getItem('yuc_search_hist_v1') || '[]');
      return [
        before >= 2,
        after === before - 1,
        stored.length === after,
        !box.hidden,
        label === '删除搜索历史「' + (firstChip ? firstChip.textContent : '') + '」',
      ].join('|');
    })()`);
    check('搜索历史可单条删除', histDelInfo === 'true|true|true|true|true', histDelInfo);

    // 清空输入并聚焦 → 浮出历史面板
    await cdp.evaluate(`(() => {
      const input = document.getElementById('search');
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
      return true;
    })()`);
    await sleep(500);
    // 必须分别判「面板可见」与「历史词数量」：hidden 为真但 innerHTML 里还留着旧 chip 时，
    // 旧断言 不等于 0|0 仍会 PASS（index.html 在 !open 时只设 hidden、不清 innerHTML）。
    const histShown = await cdp.evaluate(`(() => {
      const box = document.getElementById('searchHist');
      return JSON.stringify({ hidden: box.hidden, chips: box.querySelectorAll('.hchip').length });
    })()`);
    let histState = {};
    try { histState = JSON.parse(histShown); } catch {}
    check('聚焦空搜索框显示历史词', histState.hidden === false && histState.chips >= 1, histShown);

    // 点击历史词：回填关键词并正常搜索
    await cdp.evaluate("document.querySelector('#searchHist .hchip').click()");
    await sleep(500);
    const histFill = await cdp.evaluate(`(() => [
      document.getElementById('search').value,
      document.querySelectorAll('#grid .row').length > 0 ? 'yes' : 'no',
      document.getElementById('searchHist').hidden ? 'hidden' : 'open'
    ].join('|'))()`);
    check('点击历史词回填并搜索', histFill === [firstTitle, 'yes', 'hidden'].join('|'), histFill);

    // 键盘操作历史：↑/↓ 移动高亮，回车回填并搜索
    const histKeys = await cdp.evaluate(`(async () => {
      const input = document.getElementById('search');
      input.value = 'アビス';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 260));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise((r) => setTimeout(r, 300));
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
      await new Promise((r) => setTimeout(r, 300));
      const box = document.getElementById('searchHist');
      const count = box.querySelectorAll('.hchip').length;
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      await new Promise((r) => setTimeout(r, 120));
      const activeDown = box.querySelectorAll('.hchip.active').length;
      const firstActive = box.querySelector('.hchip.active')?.textContent || '';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      await new Promise((r) => setTimeout(r, 120));
      const secondActive = box.querySelector('.hchip.active')?.textContent || '';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
      await new Promise((r) => setTimeout(r, 120));
      const backActive = box.querySelector('.hchip.active')?.textContent || '';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise((r) => setTimeout(r, 450));
      return [
        count >= 2,
        activeDown === 1,
        firstActive === 'アビス',
        secondActive !== firstActive,
        backActive === firstActive,
        input.value,
        box.hidden ? 'hidden' : 'open',
        document.querySelectorAll('#grid .row').length > 0 ? 'cards' : 'none',
      ].join('|');
    })()`);
    check(
      '搜索历史支持 ↑/↓ 选择与回车回填',
      histKeys === 'true|true|true|true|true|アビス|hidden|cards',
      histKeys,
    );

    // 再次清空聚焦，点「清除历史」应清空存储与面板
    await cdp.evaluate(`(() => {
      const input = document.getElementById('search');
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
      return true;
    })()`);
    await sleep(400);
    const histCleared = await cdp.evaluate(`(() => {
      const btn = document.querySelector('#searchHist .hclear');
      if (!btn) return 'no-btn';
      btn.click();
      return [
        JSON.parse(localStorage.getItem('yuc_search_hist_v1') || '[]').length,
        document.getElementById('searchHist').hidden ? 'hidden' : 'open'
      ].join('|');
    })()`);
    check('清除历史后列表与存储清空', histCleared === '0|hidden', histCleared);

    // 多关键词搜索：空格分词取交集，标题中的关键词全部高亮
    const multiInfo = await cdp.evaluate(`(async () => {
      const title = ${JSON.stringify(firstTitle)};
      const words = title.trim().split(/\\s+/).filter(Boolean);
      // 尽量选不连续的两段，验证逐词高亮而不是整串命中
      const parts = title.length >= 6 ? [title.slice(0, 2), title.slice(-2)] : words;
      const input = document.getElementById('search');
      input.value = parts.join(' ');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 500));
      const rows = [...document.querySelectorAll('#grid .row')];
      const firstRow = rows[0];
      const firstTitleNow = firstRow ? (firstRow.querySelector('.row-title')?.textContent || '') : '';
      const marks = firstRow
        ? [...firstRow.querySelectorAll('.row-title mark')].map((m) => m.textContent.toLowerCase())
        : [];
      const allHit = parts.every((p) => firstTitleNow.toLowerCase().includes(p));
      const allMarked = parts.every((p) => marks.some((m) => m.includes(p)));
      return [parts.length > 1, rows.length > 0, allHit, allMarked].join('|');
    })()`);
    check('多关键词搜索取交集并全部高亮', multiInfo === 'true|true|true|true', multiInfo);

    // 兜底匹配里的查询词归一化必须只算一次：把一段长文本粘进搜索框，
    // 原先会对上万个条目各归一化一遍（2000 字实测 3.7 秒白屏）。
    // 用「绝对耗时 + 相对耗时」双判据：相对判据抵消机器快慢，绝对判据兜住长串本身。
    const longPaste = await cdp.evaluate(`(async () => {
      const grid = document.getElementById('grid');
      const input = document.getElementById('search');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const clear = async () => {
        input.value = '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(400);
      };
      const measure = (len) => new Promise((resolve) => {
        const baseline = grid.querySelectorAll('.row').length;
        const t0 = performance.now();
        input.value = '\\u3042'.repeat(len);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        const tick = () => {
          if (grid.querySelectorAll('.row').length !== baseline) { resolve(performance.now() - t0); return; }
          if (performance.now() - t0 > 9000) { resolve(-1); return; }
          setTimeout(tick, 16);
        };
        tick();
      });
      await clear();
      const short = await measure(200);
      await clear();
      const long = await measure(2000);
      await clear();
      return JSON.stringify({
        short: Math.round(short),
        long: Math.round(long),
        ratio: short > 0 && long > 0 ? Math.round((long / short) * 100) / 100 : -1,
      });
    })()`);
    let pasteState = {};
    try { pasteState = JSON.parse(longPaste); } catch {}
    check('超长搜索串 2000 字内不阻塞主线程',
      pasteState.long > 0 && pasteState.long < 1500 && pasteState.ratio > 0 && pasteState.ratio < 3,
      longPaste);

    // ---------- 多语言 / 别名搜索维度 ----------
    // 断言直接调用页面内的 __searchProbe 跑真实匹配管线，而不是在测试里重写一份逻辑：
    // 重写等于测副本，改了实现也不会让断言变红。
    // 每条断言都必须带「用例数为 0 就 FAIL」的守卫，否则 tested=0 会让它一路空跑报通过。
    const multiLangRaw = await cdp.evaluate(`(() => {
      const P = window.__searchProbe;
      if (!P) return JSON.stringify({ ok: false, why: 'no-probe' });
      const D = P.data();
      const N = P.normalizeText;
      const matchOne = (x, q, loose) => {
        const toks = P.searchTokens(N(q));
        return toks.length > 0 && toks.every((t) => P.matchesQuery(x, t, !!loose));
      };
      const out = {};

      // 1) 繁体输入：人工核定的台/港写法，逐条要求命中数与简体写法一致
      const TW = ${JSON.stringify([
        ['進擊的巨人', '进击的巨人'],
        ['葬送的芙莉蓮', '葬送的芙莉莲'],
        ['鬼滅之刃', '鬼灭之刃'],
        ['咒術迴戰', '咒术回战'],
        ['電鋸人', '电锯人'],
        ['刀劍神域', '刀剑神域'],
        ['魔法少女小圓', '魔法少女小圆'],
        ['天氣之子', '天气之子'],
        ['千與千尋', '千与千寻'],
        ['鋼之鍊金術師', '钢之炼金术师'],
        ['新世紀福音戰士', '新世纪福音战士'],
        ['灌籃高手', '灌篮高手'],
        ['孤獨搖滾', '孤独摇滚'],
        ['賽馬娘', '赛马娘'],
        ['轉生變成史萊姆', '转生变成史莱姆'],
      ])};
      let twTested = 0, twOk = 0; const twMiss = [];
      for (const [tw, cn] of TW) {
        const expect = D.filter((x) => (x.cn || '').includes(cn));
        if (!expect.length) continue;           // 该译名不在库里，不算作能力缺失
        twTested += 1;
        const got = expect.filter((x) => matchOne(x, tw, false)).length;
        if (got === expect.length) twOk += 1;
        else twMiss.push(tw + '→' + got + '/' + expect.length);
      }
      out.tw = { tested: twTested, hit: twOk, miss: twMiss };

      // 2) 片假名输入折成平假名后仍应命中（用户不会记得库里存的是哪种假名）
      let kTested = 0, kOk = 0;
      for (const x of D) {
        if (!/[\\u30A1-\\u30F6]/.test(x.n || '')) continue;
        const hira = x.n.replace(/[\\u30A1-\\u30F6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
        if (hira === x.n) continue;
        kTested += 1;
        if (matchOne(x, hira, false)) kOk += 1;
      }
      out.kana = { tested: kTested, hit: kOk };

      // 3) 英文别名原样搜（数据里的 al 字段，用户从外部看到的英文名）
      let aTested = 0, aOk = 0; const aMiss = [];
      for (const x of D) {
        const a = (x.al || []).find((s) => /^[A-Za-z][A-Za-z0-9 :!?.,'-]{3,}$/.test(String(s)));
        if (!a) continue;
        aTested += 1;
        if (matchOne(x, String(a), false)) aOk += 1;
        else if (aMiss.length < 5) aMiss.push(String(a));
      }
      out.alias = { tested: aTested, hit: aOk, miss: aMiss };

      // 4) 全角输入（中文输入法下常打出全角字母与空格）
      let fTested = 0, fOk = 0;
      const toFull = (s) => s.replace(/[!-~]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xFEE0));
      for (const x of D) {
        const cn = (x.cn || '').trim();
        if (!cn || !/[!-~]/.test(cn)) continue;   // 只取本身含半角字符的标题
        fTested += 1;
        if (matchOne(x, toFull(cn), false)) fOk += 1;
      }
      out.full = { tested: fTested, hit: fOk };

      return JSON.stringify(out);
    })()`);

    {
      const r = JSON.parse(multiLangRaw || '{}');
      const pctOk = (o) => o && o.tested > 0 && o.hit === o.tested;
      check('繁中输入可命中简体条目', pctOk(r.tw), r.tw ? `${r.tw.hit}/${r.tw.tested}${(r.tw.miss || []).length ? ' 漏:' + r.tw.miss.join(',') : ''}` : multiLangRaw);
      check('片假名输入折平假名后仍命中', pctOk(r.kana), r.kana ? `${r.kana.hit}/${r.kana.tested}` : multiLangRaw);
      check('英文别名可搜到对应条目', pctOk(r.alias), r.alias ? `${r.alias.hit}/${r.alias.tested}${(r.alias.miss || []).length ? ' 漏:' + r.alias.miss.join(',') : ''}` : multiLangRaw);
      check('全角输入可命中半角标题', pctOk(r.full), r.full ? `${r.full.hit}/${r.full.tested}` : multiLangRaw);
    }

    // ---------- 季数归一化 / 类型词（v1.6.25） ----------
    // A：用户写「2」「S2」「Season 2」「第二季」「2期」，库里存的是其中任意一种。
    // B：「剧场版」在库里是 x.p 分类而不是标题用词，当关键词做文本匹配必然落空。
    // 两项都用全库逐条构造，并带「用例为 0 就 FAIL」守卫。
    const seasonRaw = await cdp.evaluate(`(() => {
      const P = window.__searchProbe;
      if (!P || !P.extractSeason) return JSON.stringify({ ok: false, why: 'no-probe' });
      const D = P.data();
      const N = P.normalizeText;
      const out = {};

      // 1) 抽取器本身：同一季的不同写法必须折到同一个 (kind,num)
      //    注意「部分/cour」要折成 kind='c'，不能与「季」混为一谈——
      //    库里「第2部分」的原文是「第2クール」，「间谍过家家 第2部分」其实是第一季后半。
      const EXTRACT = [
        ['第二季', 's', '2'],
        ['第2季', 's', '2'],
        ['2期', 's', '2'],
        ['第2期', 's', '2'],
        ['Season 2', 's', '2'],
        ['SEASON 3', 's', '3'],
        ['最终季', '', ''],
        ['第2部分', 'c', '2'],
        ['Part 2', 'c', '2'],
        ['进击的巨人4', 'any', '4'],
        ['86', '', ''],
        ['2.5次元的诱惑', '', ''],
        ['29岁单身冒险家', '', ''],
      ];
      let exTested = 0, exOk = 0; const exMiss = [];
      for (const [txt, kind, num] of EXTRACT) {
        const r = P.extractSeason(N(txt));
        exTested += 1;
        const gotKind = r ? r.kind : '';
        const gotNum = r ? String(r.num) : '';
        if (gotKind === kind && gotNum === num) exOk += 1;
        else exMiss.push(txt + '→' + (r ? gotKind + '/' + gotNum : 'null'));
      }
      out.extract = { tested: exTested, hit: exOk, miss: exMiss };

      // 2) 端到端：条目中文名里**本身就带季数写法**时，换成另一种写法去搜仍须命中。
      //    关键点是用统一的「第N季」去搜库里存成「Season N」「N期」的条目——
      //    这才验证「查询侧折算」真的生效，而不是碰巧字符串对上了。
      //    判决走页面内的 parseQuery + queryFits，与运行时完全同一份代码。
      //
      //    只收「中文名本身就含季数」的条目：像「镇魂街 王国纷争篇」原文用副标题
      //    而不是季数（其实是第 5 季），数据里根本没有「第5季」这个写法，
      //    把它算进分母只会把数据缺口当成搜索缺陷。
      //
      //    也要排除 cour（第N部分）：库里「第2部分」原文是「第2クール」，
      //    「间谍过家家 第2部分」是第一季后半而不是第二季，用「第2季」搜不到它是
      //    正确行为，不该算失败。
      let e2eTested = 0, e2eOk = 0; const e2eMiss = [];
      for (const x of D) {
        const cn = x.cn || '';
        if (!cn || cn.length > 40) continue;
        const s = P.seasonOfItem(x);
        if (!s || !s.num) continue;
        if (s.kind === 'c') continue;                     // cour 与季不同义，跳过
        if (/部分|クール|part\\s*\\d/i.test(cn)) continue;   // 同上，按标题再挡一次
        // 中文名里必须真的含季数写法，否则数据侧无从对齐
        if (!/[第季期]|season/i.test(cn)) continue;
        // 主体词：剥掉序号片段后剩下的部分，必须够长才不至于命中一大片
        const body = (s.rest || '').trim();
        if (!body || body.length < 2) continue;
        const sameBody = D.filter((y) => (y.cn || '').indexOf(body) >= 0).length;
        if (sameBody < 1 || sameBody > 20) continue;
        // 上限必须先判后加。写成「先 += 1 再 break」会让计数比实际评估多 1，
        // 于是 hit === tested 这种全等判据永远差一条，报「399/400」这种假失败。
        if (e2eTested >= 400) break;   // 取够样本即可，不必跑完整个 1 万条
        e2eTested += 1;
        // 统一用「主体 第N季」搜（与库里原写法可能不同，正是要测的点）
        const q = body + ' 第' + s.num + '季';
        const parsed = P.parseQuery(P.searchTokens(N(q)));
        const ok = P.queryFits(parsed, x, false);
        if (ok) e2eOk += 1;
        else if (e2eMiss.length < 6) e2eMiss.push(cn + ' ← 「' + q + '」');
      }
      out.e2e = { tested: e2eTested, hit: e2eOk, miss: e2eMiss };

      // 3) 类型词：x.p 是「剧场版」的条目，用「主体 剧场版」搜必须能搜到
      let tyTested = 0, tyOk = 0; const tyMiss = [];
      for (const x of D) {
        if (x.p !== '剧场版') continue;
        const cn = x.cn || '';
        if (!cn || cn.length < 4) continue;
        const body = cn.replace(/^剧场版\\s*/, '').replace(/^剧场总集篇/, '').split(/[\\s！!～~]/)[0];
        if (!body || body.length < 2) continue;
        if (D.filter((y) => (y.cn || '').indexOf(body) >= 0).length < 2) continue;
        if (tyTested >= 300) break;   // 先判后加，理由同 e2e
        tyTested += 1;
        // 该主体确实存在剧场版分类的条目，且 typeMatchOf 判真
        if (P.typeMatchOf('剧场版', x)) tyOk += 1;
        else if (tyMiss.length < 5) tyMiss.push(cn);
      }
      out.type = { tested: tyTested, hit: tyOk, miss: tyMiss };

      // 4) 数字开头的作品名不能被当成季数。库里「86 -不存在的战区-」的 86 是作品名本身，
      //    若把首个纯数字 token 当季数（差一版就是这样），"86 -不存在的战区- 2" 会拿 86
      //    去比目标条目的 cour 序号 2，直接 0 结果。判据是「裸数字只有当它左侧已经有
      //    主体词时才是季数」——季数在语义上是主体的后缀，前面没主体只能是标题的一部分。
      {
        const CASES = [
          ['86 -不存在的战区- 2', '86 -不存在的战区- 第2部分'],
          ['86 2', '86 -不存在的战区- 第2部分'],
          ['86 不存在的战区 2', '86 -不存在的战区- 第2部分'],
        ];
        let dTested = 0, dOk = 0; const dMiss = [];
        for (const [q, expectCn] of CASES) {
          const parsed = P.parseQuery(P.searchTokens(N(q)));
          const target = D.find((x) => (x.cn || '') === expectCn);
          if (!target) continue;                 // 数据里没有就跳过，不计入分母
          dTested += 1;
          // 断言两件事：86 没被当季数，且目标条目真的被判为命中
          const seasonNum = parsed.wantSeason ? parsed.wantSeason.num : '';
          const hit = P.queryFits(parsed, target, false);
          if (seasonNum === '2' && hit) dOk += 1;
          else dMiss.push(q + '→season=' + (seasonNum || 'null') + ',hit=' + hit);
        }
        // 用例数为 0 必须 FAIL：否则数据变化后这条断言会静默空跑（0===0 恒真）
        out.digitLead = { tested: dTested, hit: dOk, miss: dMiss };

        // 反向验证：模拟「去掉 restTokens.length > 0 前置条件」的旧规则，确认该查询确实会
        // 回归失败。旧规则是「纯数字 + 还有别的关键词就当季数」，这里直接把 86 手工当成
        // 季数 86 构造判定，若它仍能命中目标条目，说明这条断言没有在测真问题。
        const target2 = D.find((x) => (x.cn || '') === '86 -不存在的战区- 第2部分');
        const badParsed = { typeWant: [], wantSeason: { kind: 'any', num: '86' },
          restTokens: ['-不存在的战区-'] };
        out.digitLead.guardOk = !!(target2 && !P.queryFits(badParsed, target2, false));
      }

      // 5) 最根本的不变量：**每条目用自己的中文名搜，必须能搜到自己**。
      //    这条不依赖任何具体写法假设，只要求「库里有这条、用户照着抄一遍就该找得到」。
      //    此前它并不成立：parsed 在 token 层面抽季数、seasonOfItem 在整串层面判断，
      //    「心理测量者3 FIRST INSPECTOR」首 token 以数字结尾被抽成季数 3，而整串以
      //    INSPECTOR 结尾抽不出序号 → any3 vs null → 用自己的名字都搜不到自己。
      //    全库曾有 137 条中文名、158 条原名这样失败。修法是「季数只从最后一个 token 抽」。
      //
      //    阈值不能设 100%：剩余少数是「同时含季号与 cour」的标题
      //    （夜樱家的大作战 第二季 第2部分），查询只抽末尾 cour、条目有两个维度，
      //    属于当前设计的已知边界，不是缺陷。设 99.5% 并写明原因。
      {
        let sTested = 0, sOk = 0; const sMiss = [];
        for (const x of D) {
          const cn = String(x.cn || '').trim();
          if (!cn) continue;
          sTested += 1;
          const parsed = P.parseQuery(P.searchTokens(N(cn)));
          if (P.queryFits(parsed, x, false)) sOk += 1;
          else if (sMiss.length < 6) sMiss.push(cn);
        }
        const rate = sTested ? sOk / sTested : 0;
        out.selfSearch = { tested: sTested, hit: sOk, miss: sMiss, rate: rate };
      }

      // 6) 误报守卫：末位规则是「收紧」，必须确认没把不相干条目放进来。
      //    用「主体 第N季」搜，结果里出现的条目其主体必须与查询主体相关。
      //    比较走 compactText + 抹标点：库里同一作品有「降世神通:」与「降世神通：」
      //    这类全角/半角差异，直接 indexOf 会把同一部作品误判成无关。
      {
        const strip = (v) => P.compactText(N(String(v || ''))).replace(/[\\-－—–~～:：·・\\s]/g, '');
        let fTested = 0, fBad = 0; const fEx = [];
        for (const x of D) {
          const cn = String(x.cn || '');
          if (!cn || cn.length > 30) continue;
          const s = P.seasonOfItem(x);
          if (!s || s.kind === 'c' || !s.num) continue;
          const body = (s.rest || '').trim();
          if (!body || body.length < 3) continue;
          if (D.filter((y) => (y.cn || '').indexOf(body) >= 0).length > 12) continue;
          if (fTested >= 250) break;
          fTested += 1;
          const parsed = P.parseQuery(P.searchTokens(N(body + ' 第' + s.num + '季')));
          const bodyCore = strip(body);
          const head = strip(String(body).split(/[\\s第部]/)[0]);
          const wrong = D.filter((y) => P.queryFits(parsed, y, false)).filter((y) => {
            const fs = [y.cn, y.n].concat(Array.isArray(y.al) ? y.al : []);
            if (bodyCore && fs.some((f) => strip(f).indexOf(bodyCore) >= 0)) return false;
            if (head && head.length >= 3 && fs.some((f) => strip(f).indexOf(head) >= 0)) return false;
            return true;
          });
          if (wrong.length) {
            fBad += 1;
            if (fEx.length < 4) fEx.push(body + ' 第' + s.num + '季 → ' + (wrong[0].cn || wrong[0].n)
              + ' [bodyCore=' + bodyCore + ' head=' + head + ']');
          }
        }
        // 反证：不存在的作品必须 0 结果，否则说明季数判定整体失效、上面的 0 毫无意义
        const ghost = P.parseQuery(P.searchTokens(N('不存在的作品名xyz 第9季')));
        out.misreport = { tested: fTested, bad: fBad, ex: fEx,
          guardOk: D.filter((y) => P.queryFits(ghost, y, false)).length === 0 };
      }

      return JSON.stringify(out);
    })()`);

    {
      const r = JSON.parse(seasonRaw || '{}');
      const okAll = (o) => o && o.tested > 0 && o.hit === o.tested;
      check(
        '季数写法可折算为同一序号',
        okAll(r.extract),
        r.extract ? `${r.extract.hit}/${r.extract.tested}${(r.extract.miss || []).length ? ' 差:' + r.extract.miss.join(',') : ''}` : seasonRaw,
      );
      // 端到端允许极小比例失败，但必须显式设阈值并说明原因，不能写成「大致通过」：
      // 剩余失败集中在「主体词自身含 / 或数字」的标题（乱马1/2、钻石王牌 act2），
      // 主体词里的 / 和数字会被分词与序号规则抢走，属于已知边界，不影响主流用法。
      // 阈值 99%：低于它说明折算整体失效，必须 FAIL。
      {
        const e = r.e2e || { tested: 0, hit: 0, miss: [] };
        const rate = e.tested ? e.hit / e.tested : 0;
        check(
          '条目侧季数与查询侧可对齐',
          e.tested >= 100 && rate >= 0.99,
          `${e.hit}/${e.tested} = ${(rate * 100).toFixed(1)}%${(e.miss || []).length ? ' 余:' + e.miss.slice(0, 2).join(',') : ''}`,
        );
      }
      check(
        '剧场版按分类命中而非文本匹配',
        okAll(r.type),
        r.type ? `${r.type.hit}/${r.type.tested}` : seasonRaw,
      );
      // 数字开头的作品名（86）不能被当季数，否则整条查询会 0 结果。
      // 带用例数为 0 的守卫与反向验证：guardOk 要求「首个数字被当季数时该查询确实失败」，
      // 若哪天有人把规则改回去，这一条会立刻 FAIL 而不是静默通过。
      {
        const d = r.digitLead || { tested: 0, hit: 0, miss: [] };
        check(
          '数字开头的作品名不被当作季数',
          d.tested > 0 && d.hit === d.tested && d.guardOk === true,
          `${d.hit}/${d.tested}${d.guardOk === true ? '' : ' 守卫失败'}${(d.miss || []).length ? ' 差:' + d.miss.join(';') : ''}`,
        );
      }

      // 最根本的不变量：条目用自己的中文名搜自己必须命中。
      // 阈值 99.5% 而非 100%：剩余是「同时含季号与 cour」的标题（第二季 第2部分），
      // 查询只抽末尾 cour、条目有两个维度，属当前设计的已知边界。低于 99.5% 说明
      // 「查询侧与条目侧判断口径不一致」的错位又回来了，必须 FAIL。
      {
        const s = r.selfSearch || { tested: 0, hit: 0, miss: [], rate: 0 };
        check(
          '条目用自己的中文名可搜到自己',
          s.tested >= 5000 && s.rate >= 0.995,
          `${s.hit}/${s.tested} = ${(s.rate * 100).toFixed(2)}%${(s.miss || []).length ? ' 余:' + s.miss.slice(0, 3).join(',') : ''}`,
        );
      }

      // 末位规则是「收紧」改动，必须确认没把不相干条目放进结果。
      // guardOk 是不存在的作品必须 0 结果——否则说明季数判定整体失效，
      // 那么「误报 0」只是因为它什么都没匹配上，毫无意义。
      {
        const m = r.misreport || { tested: 0, bad: 0, ex: [], guardOk: false };
        check(
          '季数筛选不混入无关条目',
          m.tested > 100 && m.bad === 0 && m.guardOk === true,
          `${m.bad}/${m.tested} 误报${m.guardOk === true ? '' : ' 守卫失败'}${(m.ex || []).length ? ' 如:' + m.ex[0] : ''}`,
        );
      }
    }

    // 清空搜索
    await cdp.evaluate(`(() => {
      const input = document.getElementById('search');
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(400);

    // 季度：改版后没有年/季筛选胶囊，番组表只靠 ‹ 上一季 / 下一季 › 与 hash 换版
    await cdp.evaluate("document.querySelector('.navitem[data-tab=\"season\"]').click(); true");
    await sleep(300);
    await cdp.evaluate("location.hash = '#tab=season&y=2024&s=1'; true");
    await sleep(600);
    const periodRows = await cdp.evaluate("document.querySelectorAll('#schedule .row').length");
    // 版次只出现在 .edition-title 里（结果条不再复述一遍季名，Phase 3 的「一个数字一个口径」）：
    // 断言改看「版次标题 + 结果条」两处合起来，口径不变。
    const periodText = await cdp.evaluate(
      "((document.getElementById('editionTitle') || {}).textContent || '') + ' / ' + document.getElementById('resultbar').textContent",
    );
    check(
      '番组表按季度渲染条目',
      periodRows > 0 && /2024 年 1 月/.test(periodText),
      `${periodRows} 条 / ${periodText.trim()}`,
    );

    const hashAfter = await cdp.evaluate('location.hash');
    check(
      '季度状态写入 URL hash',
      /(?:^|[#&])y=2024(?:&|$)/.test(hashAfter) && /(?:^|[#&])s=1(?:&|$)/.test(hashAfter),
      hashAfter,
    );

    await cdp.send('Page.reload');
    let restoredRows = 0;
    for (let i = 0; i < 40; i += 1) {
      try {
        // 番组表现在分帧绘制：第一帧只有三栏，「.row 数量 > 0」不代表画完了。
        // 等 #schedule[data-paint="done"]（全部帧落完、decorateRows 也跑完）再数行数。
        restoredRows = await cdp.evaluate(
          "document.querySelector('#schedule')?.dataset.paint === 'done' ? document.querySelectorAll('#schedule .row').length : 0",
        );
        if (restoredRows > 0) break;
      } catch {}
      await sleep(250);
    }
    const restoredPeriod = await cdp.evaluate(`(() => {
      const title = document.getElementById('editionTitle').textContent;
      const hash = location.hash;
      return [
        title,
        (hash.match(/[#&]y=(\\d+)/) || [])[1] || '',
        (hash.match(/[#&]s=(\\d+)/) || [])[1] || '',
      ].join('|');
    })()`);
    check(
      '刷新后从 hash 恢复季度',
      /2024 年 1 月/.test(restoredPeriod) && restoredPeriod.endsWith('|2024|1') &&
        restoredRows === periodRows,
      `${restoredPeriod} → ${restoredRows} 条`,
    );

    // 视图切换（grid/list/board/calendar）已随改版移除：番组表固定七栏，列表固定 .row 行。
    // 视图相关的两条断言与随后的 viewSelect 复位一并删除。

    // 浏览偏好持久化：无 hash 打开时应沿用上次季度
    const prefsRaw = await cdp.evaluate("localStorage.getItem('yuc_prefs_v1')");
    check('季度偏好已写入本地存储', /"y":"2024"/.test(String(prefsRaw)) && /"s":"1"/.test(String(prefsRaw)), String(prefsRaw));

    // 取样要和比对同一时刻，而且必须等页面真的把这份数据渲染完：
    // 上面刚重载过一次，首屏（lite）只有最近一年——那个瞬间番组表可能是空态
    // （写着「全库数据正在加载」）。诊断信息要能区分「数据还没到」和「偏好没恢复」。
    let sampledRows = 0;
    for (let i = 0; i < 40; i += 1) {
      const snap = await cdp.evaluate(`JSON.stringify({
        ready: window.__FULL_DATA_READY === true,
        rows: document.querySelectorAll('#schedule .row').length,
      })`).catch(() => '{}');
      const st = JSON.parse(snap);
      sampledRows = st.rows || 0;
      if (st.ready === true && sampledRows > 0) break;
      await sleep(250);
    }
    const periodRowsNow = sampledRows;
    await cdp.evaluate("history.replaceState(null, '', location.pathname + location.search); true");
    await cdp.send('Page.reload');
    let prefsState = '';
    let prefsDiag = '';
    for (let i = 0; i < 40; i += 1) {
      try {
        const snap = await cdp.evaluate(`(() => {
          const hash = location.hash;
          return JSON.stringify({
            rows: document.querySelectorAll('#schedule .row').length,
            y: (hash.match(/[#&]y=(\\d+)/) || [])[1] || '',
            s: (hash.match(/[#&]s=(\\d+)/) || [])[1] || '',
            ready: window.__FULL_DATA_READY === true,
          });
        })()`);
        const st = JSON.parse(snap);
        prefsState = st.rows + '|' + st.y + '|' + st.s;
        // 诊断信息随判定一起带上：真出现不一致时能直接看出是「数据还没到」还是「偏好没恢复」
        prefsDiag = 'ready=' + st.ready + ' rows=' + st.rows + ' 期望=' + periodRowsNow + '|2024|1';
        if (prefsState === periodRowsNow + '|2024|1') break;
      } catch {}
      await sleep(250);
    }
    check('无 hash 打开时沿用上次季度', prefsState === periodRowsNow + '|2024|1', prefsState + '（' + prefsDiag + '）');

    // 搜索词也是浏览状态的一部分：hash 里一直写着它、applyStateMap 也会读它，
    // 但 savePrefs 曾经漏掉这个字段——于是「带 hash 刷新」能恢复搜索，
    // 「从桌面图标重新打开」（无 hash，只能靠 prefs）却只剩筛选条件、搜索框空着，
    // 用户看到的是一份「筛选还在、搜索没了」的混合状态。
    await cdp.evaluate("document.querySelector('.navitem[data-tab=\"all\"]').click(); true");
    await sleep(300);
    await cdp.evaluate(`(() => {
      const input = document.getElementById('search');
      input.value = 'fate';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(500);
    const hashWithQ = await cdp.evaluate("location.hash");
    await cdp.evaluate("history.replaceState(null, '', location.pathname + location.search); true");
    await cdp.send('Page.reload');
    for (let i = 0; i < 60; i += 1) {
      try { if (await cdp.evaluate('window.__FULL_DATA_READY === true')) break; } catch {}
      await sleep(250);
    }
    const qRestored = await cdp.evaluate(`(() => {
      const raw = String(location.hash || '');
      return [document.getElementById('search').value, /[#&]q=fate(&|$)/.test(raw) ? 'hash-q' : 'no-hash-q'].join('|');
    })()`);
    check(
      '无 hash 打开时搜索词一并恢复',
      /[#&]q=fate(&|$)/.test(hashWithQ) && qRestored === 'fate|hash-q',
      hashWithQ + ' → ' + qRestored,
    );
    await cdp.evaluate(`(() => {
      const input = document.getElementById('search');
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(400);

    // 筛选项必须覆盖数据中实际出现的平台与地区
    const platformValues = await cdp.evaluate("[...document.getElementById('platform').options].map((o) => o.value)");
    const regionValues = await cdp.evaluate("[...document.getElementById('region').options].map((o) => o.value)");
    check(
      '类型筛选覆盖数据中全部平台值',
      platformValues.includes('动态漫画') && platformValues.includes('其他'),
      platformValues.join(' / '),
    );
    check(
      '地区筛选覆盖数据中全部地区值',
      regionValues.includes('美国') && regionValues.includes('韩国'),
      regionValues.join(' / '),
    );

    const genreValues = await cdp.evaluate("[...document.getElementById('genre').options].map((o) => o.value)");
    check(
      '题材筛选覆盖数据中的题材',
      genreValues.includes('sci') && genreValues.includes('rom'),
      genreValues.join(' / '),
    );

    const genreFilterState = await cdp.evaluate(`(async () => {
      const data = window.ANIME_DATA || [];
      const byId = new Map(data.map((x) => [String(x.i), x]));
      const row = [...document.querySelectorAll('#grid .row')].find((c) => {
        const it = byId.get(c.dataset.id) || {};
        return (it.tg || []).length;
      });
      if (!row) return 'no-row';
      const item = byId.get(row.dataset.id) || {};
      const g = (item.tg || [])[0];
      if (!g) return 'no-genre';
      const sel = document.getElementById('genre');
      sel.value = g;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 400));
      const rows = [...document.querySelectorAll('#grid .row')];
      const ok = rows.length > 0 &&
        rows.every((c) => ((byId.get(c.dataset.id) || {}).tg || []).includes(g));
      const result = [ok, decodeURIComponent(location.hash).includes('gr=' + g), sel.value === g].join('|');
      sel.value = 'all';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 300));
      return result;
    })()`);
    check('题材筛选可正常收窄结果并写入 URL', genreFilterState === 'true|true|true', genreFilterState);

    // 键盘可达性：Tab 应能聚焦到条目标题链接，Enter/Space 可打开节目单
    await cdp.evaluate("document.querySelector('.search input').focus(); true");
    let focusedCard = false;
    for (let i = 0; i < 80; i += 1) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
      if (await cdp.evaluate("document.activeElement.classList.contains('row-link')")) {
        focusedCard = true;
        break;
      }
    }
    const ring = await cdp.evaluate(`(() => {
      const el = document.activeElement;
      return getComputedStyle(el).outlineStyle + '|' + el.matches(':focus-visible');
    })()`);
    check('条目可键盘聚焦并显示焦点环', focusedCard && ring === 'solid|true', ring);

    const pressKey = async (key, code, vk, text) => {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, text });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
      await sleep(350);
    };
    const modalOpenBefore = await cdp.evaluate("!document.getElementById('program').hidden");
    await pressKey('Enter', 'Enter', 13, '\r');
    let enterOpened = await cdp.evaluate("!document.getElementById('program').hidden");
    if (!enterOpened) {
      // 部分无头环境不下发 Enter 的默认点击，退而验证空格的激活行为
      await pressKey(' ', 'Space', 32, ' ');
      enterOpened = await cdp.evaluate("!document.getElementById('program').hidden");
    }
    check('Enter/Space 可打开节目单', modalOpenBefore === false && enterOpened === true, `${modalOpenBefore} → ${enterOpened}`);
    await cdp.evaluate("document.getElementById('modalClose').click()");
    await sleep(200);

    // 「/」聚焦搜索框：番组表没有检索栏（index.html 里按 / 不会交焦点给看不见的输入框），
    // 这条必须在有检索栏的页面验证，所以先于翻版测试
    await cdp.evaluate("document.activeElement.blur(); true");
    await pressKey('/', 'Slash', 191, '/');
    const slashFocus = await cdp.evaluate('document.activeElement.id');
    check('「/」聚焦搜索框', slashFocus === 'search', slashFocus);

    // 季度切换：番组表里 ←/→ 翻版，跨年进位；箭头按钮同效
    await cdp.evaluate("document.activeElement.blur(); document.querySelector('.navitem[data-tab=\"season\"]').click(); true");
    await sleep(300);
    await cdp.evaluate("location.hash = '#tab=season&y=2024&s=1'; true");
    await sleep(400);
    const readPeriod = () => cdp.evaluate(
      "(location.hash.match(/[#&]y=(\\d+)/) || [])[1] + '-' + (location.hash.match(/[#&]s=(\\d+)/) || [])[1]",
    );
    await pressKey('ArrowRight', 'ArrowRight', 39);
    const afterRight = await readPeriod();
    await pressKey('ArrowLeft', 'ArrowLeft', 37);
    await pressKey('ArrowLeft', 'ArrowLeft', 37);
    const afterLeft = await readPeriod();
    check('←/→ 切换季度并跨年', afterRight === '2024-4' && afterLeft === '2023-10', `${afterRight} → ${afterLeft}`);

    await cdp.evaluate("document.activeElement.blur(); document.getElementById('prevSeason').click(); true");
    await sleep(300);
    const prevPeriod = await readPeriod();
    check('季度箭头按钮可用', prevPeriod === '2023-7', prevPeriod);

    // 回到本季：从久远年份一键跳回当前年份与季度
    const nowSeasonInfo = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      location.hash = '#tab=season&y=2005&s=1';
      await wait(400);
      const m = new Date().getMonth();
      const season = String(m < 3 ? 1 : m < 6 ? 4 : m < 9 ? 7 : 10);
      const clue = [1, 4, 7, 10].indexOf(Number(season));
      const nowYear = new Date().getFullYear();
      const endYear = (window.ANIME_META || {}).endYear || nowYear;
      const expectY = String(nowYear > endYear ? endYear : nowYear);
      const expectS = nowYear > endYear ? '10' : season;
      document.getElementById('nowSeasonBtn').click();
      await wait(400);
      const hash = location.hash;
      return [
        document.getElementById('editionTitle').textContent,
        (hash.match(/[#&]y=(\\d+)/) || [])[1] || '',
        (hash.match(/[#&]s=(\\d+)/) || [])[1] || '',
        clue >= 0,
        expectY,
        expectS,
      ].join('|');
    })()`);
    const nowParts = nowSeasonInfo.split('|');
    check(
      '「本季」可跳回当前季度',
      nowParts[3] === 'true' && nowParts[1] === nowParts[4] && nowParts[2] === nowParts[5] &&
        nowParts[0].indexOf(nowParts[4]) >= 0,
      nowSeasonInfo,
    );

    // 默认季度必须与「本季」同一个口径：把时钟拨到数据之后（2027-01-05，数据停在 2026），
    // 首屏应落在最新有数据的 2026 年 10 月，而不是去年同一个月份的 2026 年 1 月
    const clockStub = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const RealDate = Date;
        const FIXED = new RealDate('2027-01-05T10:00:00Z').getTime();
        class FakeDate extends RealDate {
          constructor(...args) { if (args.length === 0) super(FIXED); else super(...args); }
          static now() { return FIXED; }
        }
        window.Date = FakeDate;
      })();`,
    });
    await cdp.evaluate("localStorage.removeItem('yuc_prefs_v1'); history.replaceState(null, '', location.pathname + '#tab=season'); true");
    await cdp.send('Page.reload');
    let bootQuarter = '';
    for (let i = 0; i < 80; i += 1) {
      try {
        bootQuarter = await cdp.evaluate(`(() => {
          if (!window.__FULL_DATA_READY) return '';
          const meta = window.ANIME_META || {};
          const hash = location.hash;
          return [
            new Date().getFullYear(),
            meta.endYear,
            (hash.match(/[#&]y=(\\d+)/) || [])[1] || '',
            (hash.match(/[#&]s=(\\d+)/) || [])[1] || '',
            document.getElementById('editionTitle').textContent,
          ].join('|');
        })()`);
        if (bootQuarter) break;
      } catch {}
      await sleep(250);
    }
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: clockStub.result.identifier });
    await cdp.evaluate("localStorage.removeItem('yuc_prefs_v1'); true");
    await cdp.send('Page.reload');
    for (let i = 0; i < 80; i += 1) {
      try { if (await cdp.evaluate('window.__FULL_DATA_READY === true')) break; } catch {}
      await sleep(250);
    }
    const bootParts = bootQuarter.split('|');
    check(
      '数据未覆盖当前季度时，默认视图落在最新季度',
      bootParts[0] === '2027' && bootParts[2] === String(bootParts[1]) && bootParts[3] === '10',
      bootQuarter,
    );

    // 页面挂着跨过季度边界（PWA 常见）：`now` 是启动常量，「本季」与命令面板
    // 若继续读它，就会坚持说「已经在当前季度」，用户再也回不到新的那一季
    const mutableClock = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const RealDate = Date;
        window.__fakeNow = new RealDate('2026-09-30T12:00:00Z').getTime();
        class FakeDate extends RealDate {
          constructor(...args) { if (args.length === 0) super(window.__fakeNow); else super(...args); }
          static now() { return window.__fakeNow; }
        }
        window.Date = FakeDate;
      })();`,
    });
    await cdp.evaluate("localStorage.removeItem('yuc_prefs_v1'); history.replaceState(null, '', location.pathname); true");
    await cdp.send('Page.reload');
    for (let i = 0; i < 80; i += 1) {
      try { if (await cdp.evaluate('window.__FULL_DATA_READY === true')) break; } catch {}
      await sleep(250);
    }
    const rollover = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const read = () => {
        const hash = location.hash;
        return ((hash.match(/[#&]y=(\\d+)/) || [])[1] || '') + '-' +
          ((hash.match(/[#&]s=(\\d+)/) || [])[1] || '');
      };
      const boot = read();
      // 不刷新，把时钟推过季度边界（9 月底 → 10 月初）
      window.__fakeNow = new Date('2026-10-01T00:30:00Z').getTime();
      document.getElementById('nowSeasonBtn').click();
      await wait(300);
      const viaButton = read();
      // 先离开当前季度，再让「本季」自己跳回来（命令面板已随改版移除）
      location.hash = '#tab=season&y=2023&s=1';
      await wait(400);
      const away = read();
      document.getElementById('nowSeasonBtn').click();
      await wait(300);
      return [boot, viaButton, away, read()].join('|');
    })()`);
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: mutableClock.result.identifier });
    await cdp.evaluate("localStorage.removeItem('yuc_prefs_v1'); true");
    await cdp.send('Page.reload');
    for (let i = 0; i < 80; i += 1) {
      try { if (await cdp.evaluate('window.__FULL_DATA_READY === true')) break; } catch {}
      await sleep(250);
    }
    const ro = rollover.split('|');
    check(
      '跨过季度边界后「本季」指向最新季度',
      ro[0] === '2026-7' && ro[1] === '2026-10' && ro[2] === '2023-1' && ro[3] === '2026-10',
      rollover,
    );

    // 封面失败兜底：改版后没有 .loaded / .noimg 状态类，onerror 直接把破损图隐藏，
    // 缩略图框（.thumb）保留纸色底，不留碎图标
    const coverFallback = await cdp.evaluate(`(() => {
      const thumbs = [...document.querySelectorAll('.thumb')].filter((c) => c.querySelector('img'));
      if (!thumbs.length) return 'too-few';
      const img = thumbs[0].querySelector('img');
      img.dispatchEvent(new Event('error'));
      return [img.style.display || 'visible', thumbs[0].className].join('|');
    })()`);
    check('封面加载失败时隐藏破损图', coverFallback === 'none|thumb', coverFallback);

    // 封面加速：双档 srcset + 首屏前 5 张 eager/高优先级
    const coverLoading = await cdp.evaluate(`(() => {
      const imgs = [...document.querySelectorAll('.thumb img')];
      const first = imgs[0];
      const srcsetOk = !!first && /\\/r\\/200\\//.test(first.getAttribute('srcset') || '') &&
        /\\b400w\\b/.test(first.getAttribute('srcset') || '');
      const eager = imgs.slice(0, 5).filter((img) =>
        img.getAttribute('loading') === 'eager' && img.getAttribute('fetchpriority') === 'high').length;
      const preconnect = !!document.querySelector('link[rel="preconnect"][href*="bgmimg.anibt.net"]');
      return [srcsetOk, eager, preconnect, imgs.length > 5].join('|');
    })()`);
    check('封面双档 srcset 且首屏优先加载', coverLoading === 'true|5|true|true', coverLoading);

    // 追番状态：旧数据迁移 → 状态面板 → 状态筛选
    const legacyIds = await cdp.evaluate("window.ANIME_DATA.slice(0, 2).map((x) => String(x.i))");
    await cdp.evaluate(`localStorage.setItem('yuc_my_anime_v1', JSON.stringify({ ${JSON.stringify(legacyIds[0])}: 1700000000000, ${JSON.stringify(legacyIds[1])}: 1700000001000 }))`);
    await cdp.send('Page.reload');
    await sleep(1600);
    await cdp.evaluate("document.querySelector('.navitem[data-tab=\"mine\"]').click()");
    await sleep(500);
    const legacyState = await cdp.evaluate(`(() => {
      const marks = [...document.querySelectorAll('#grid .row .mark')].map((b) => b.textContent.trim());
      return [document.querySelectorAll('#grid .row').length, document.getElementById('mineCount').textContent, marks.join(',')].join('|');
    })()`);
    check('旧版数字数据迁移为「看完」', legacyState === '2|2|看完,看完', legacyState);

    // 状态行（statusRow）已随改版移除：我的番剧固定按状态分组（想看/在看/搁置/看完/弃番），空组不渲染
    const countsText = await cdp.evaluate(`(() => {
      const o = {};
      document.querySelectorAll('#grid .mgroup').forEach((g) => {
        o[g.dataset.status] = g.querySelector('.col-head .n').textContent;
      });
      return JSON.stringify(o);
    })()`);
    check('我的番剧按状态分组统计正确', countsText === '{"done":"2"}', countsText);

    await cdp.evaluate("document.querySelector('#grid .row .row-link').click()");
    await sleep(300);
    // R7：新增「搁置」态，状态面板 4 → 5；断言随之改口径（仍校验面板数量与顺序由 STATUS_ORDER 决定）
    const modalOpts = await cdp.evaluate("document.getElementById('program').hidden ? 0 : document.querySelectorAll('#statusOpts [data-status]').length");
    check('我的番剧可打开状态面板', modalOpts === 5, `${modalOpts} 个状态`);

    await cdp.evaluate("document.querySelector('#statusOpts [data-status=\"doing\"]').click()");
    await sleep(400);
    const statusAfter = await cdp.evaluate(`(() => {
      const mark = document.querySelector('#grid .row .mark');
      const doing = document.querySelector('#grid .mgroup[data-status="doing"] .col-head .n');
      const stored = JSON.parse(localStorage.getItem('yuc_my_anime_v1'));
      const vals = Object.keys(stored).map((k) => stored[k].s).sort().join(',');
      return [mark ? mark.textContent.trim() : '', doing ? doing.textContent : '', vals].join('|');
    })()`);
    check('状态切换与持久化生效', statusAfter === '在看|1|doing,done', statusAfter);

    // 我的番剧不再有状态筛选行：分组本身就是状态视图，原「按追番状态筛选」断言随功能移除。

    // 全库检索的状态过滤：状态行已移除，改成「仅未看」/「仅在看」两个勾选按钮
    const searchStatusInfo = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const closeBtn = document.getElementById('modalClose');
      if (!document.getElementById('program').hidden) closeBtn.click();
      await wait(200);
      const doingId = document.querySelector('#grid .row').dataset.id;
      const item = window.ANIME_DATA.find((x) => String(x.i) === doingId) || {};
      const title = item.cn || item.n;
      document.querySelector('.navitem[data-tab="all"]').click();
      await wait(300);
      const input = document.getElementById('search');
      input.value = title;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(450);
      const allCount = document.querySelectorAll('#grid .row').length;
      document.getElementById('watchingBtn').click();
      await wait(300);
      const doingCount = document.querySelectorAll('#grid .row').length;
      document.getElementById('unseenBtn').click();
      await wait(300);
      const wantCount = document.querySelectorAll('#grid .row').length;
      // 再点一次当前生效的那个即取消：两个按钮共用 state.status，天然互斥
      document.getElementById('unseenBtn').click();
      await wait(300);
      const backCount = document.querySelectorAll('#grid .row').length;
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(300);
      return [allCount, doingCount, wantCount, backCount, doingId].join('|');
    })()`);
    const ssParts = searchStatusInfo.split('|');
    check(
      '全库检索可按追番状态过滤',
      Number(ssParts[0]) >= 1 && Number(ssParts[1]) >= 1 && ssParts[2] === '0' && ssParts[3] === ssParts[0],
      searchStatusInfo,
    );

    // 记录当前收藏条目，供导入合并使用
    await cdp.evaluate("document.querySelector('.navitem[data-tab=\"mine\"]').click()");
    await sleep(300);
    const targetId = await cdp.evaluate("document.querySelector('#grid .row').dataset.id");
    await cdp.evaluate("document.getElementById('modalClose').click()");
    await sleep(300);

    // 导出：CSV / Markdown 均有反馈
    // 这里只验 toast 文案，不需要真的落盘。早先直接点按钮，导出会落到浏览器默认下载目录
    // （Windows 上是用户的 Downloads），每轮 verify 都在用户目录里堆「我的番剧-*.csv」。
    // 真下载由套件末尾「导出真的落地成文件」那条负责，那里已把 downloadPath 指到项目内。
    const exportToast = async (id) => {
      await cdp.evaluate(`(() => {
        window.__origAnchorClick = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function () {};
        document.getElementById(${JSON.stringify(id)}).click();
      })()`);
      await sleep(250);
      const text = await cdp.evaluate("document.getElementById('toast').textContent");
      await cdp.evaluate("HTMLAnchorElement.prototype.click = window.__origAnchorClick; delete window.__origAnchorClick;");
      return text;
    };
    const csvToast = await exportToast('exportCsv');
    const mdToast = await exportToast('exportMd');
    check('可导出 CSV 与 Markdown', /CSV：2 部/.test(csvToast) && /Markdown：2 部/.test(mdToast), `${csvToast} / ${mdToast}`);

    // 导出后记录备份时间：提示从「尚未备份」变为「上次备份 M/D」
    const backupAfter = await cdp.evaluate(`(() => {
      const key = localStorage.getItem('yuc_backup_v1');
      const text = document.getElementById('backupHint').textContent;
      const d = new Date(Number(key));
      const parts = text.replace('上次备份 ', '').split('/');
      return [
        key ? 'set' : 'none',
        parts.length === 2 && /^\\d+$/.test(parts[0]) && /^\\d+$/.test(parts[1]),
        parts[0] === String(d.getMonth() + 1) && parts[1] === String(d.getDate()),
        !document.getElementById('backupHint').hidden,
      ].join('|');
    })()`);
    check('导出后提示上次备份时间', backupAfter === 'set|true|true|true', backupAfter);

    // 导入：新条目按文件状态加入，已有条目保留本地状态
    const importResult = await cdp.evaluate(`(async () => {
      const stored = JSON.parse(localStorage.getItem('yuc_my_anime_v1'));
      const other = Object.keys(stored).find((key) => key !== ${JSON.stringify(targetId)});
      const fresh = window.ANIME_DATA.find((x) => !stored[String(x.i)]).i;
      const payload = { version: 2, items: [
        { id: Number(${JSON.stringify(targetId)}), status: 'want' },
        { id: Number(other), status: 'want' },
        { id: fresh, status: 'want' }
      ] };
      const dt = new DataTransfer();
      dt.items.add(new File([JSON.stringify(payload)], 'test.json', { type: 'application/json' }));
      const input = document.getElementById('fileInput');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 800));
      const after = JSON.parse(localStorage.getItem('yuc_my_anime_v1'));
      return [
        after[${JSON.stringify(targetId)}].s,
        after[String(other)].s,
        after[String(fresh)].s,
        document.getElementById('mineCount').textContent,
        document.getElementById('toast').textContent,
      ].join('|');
    })()`);
    check(
      '导入合并且不覆盖本地状态',
      // 判据只匹配文案主体，不比对整段 textContent：toast 上的「撤销」按钮文字
      // 也会进 textContent，写成全文相等后，给提示加个按钮就会把这条断言打挂
      // （实际发生过一次）。这里用前缀 + 状态三段来判断。
      importResult && importResult.indexOf('doing|done|want|3|') === 0 &&
      /^导入完成：新增 1 部，合并 2 部/.test(importResult.split('|')[4] || ''),
      importResult,
    );

    // 导入一份与本地完全一致的备份：不能报「合并 N 部」，也不能给撤销按钮——
    // 同一个函数已经算出 touched 为空，再报改动数就是自相矛盾
    const importNoop = await cdp.evaluate(`(async () => {
      const stored = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
      const items = Object.keys(stored).map((id) => ({ id: Number(id), status: stored[id].s }));
      const dt = new DataTransfer();
      dt.items.add(new File([JSON.stringify({ version: 3, items, deleted: {} })], 'same.json', { type: 'application/json' }));
      const input = document.getElementById('fileInput');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 800));
      const toastEl = document.getElementById('toast');
      return [toastEl.textContent, toastEl.querySelector('button') ? 'undo' : 'no-undo'].join('|');
    })()`);
    const noopParts = importNoop.split('|');
    check(
      '导入无变化时不报改动数',
      /^导入完成：没有需要变更的内容/.test(noopParts[0] || '') && noopParts[1] === 'no-undo',
      importNoop,
    );

    // 详情元信息补充「加入」时间，取自收藏记录的 t
    const joinedInfo = await cdp.evaluate(`(async () => {
      const row = document.querySelector('#grid .row');
      const id = row.dataset.id;
      row.querySelector('.row-link').click();
      await new Promise((r) => setTimeout(r, 300));
      const chips = [...document.querySelectorAll('#detailMeta .chip')];
      const chip = chips.find((c) => c.querySelector('i')?.textContent === '加入');
      const stored = JSON.parse(localStorage.getItem('yuc_my_anime_v1'))[id];
      const d = new Date((stored && stored.t) || 0);
      const pad = (n) => String(n).padStart(2, '0');
      const expect = d.getFullYear() + '/' + pad(d.getMonth() + 1) + '/' + pad(d.getDate());
      const text = chip ? chip.textContent : '';
      document.getElementById('modalClose').click();
      await new Promise((r) => setTimeout(r, 200));
      return [chips.length, text === '加入' + expect, document.getElementById('program').hidden].join('|');
    })()`);
    {
      const [chipCount, joinedOk, panelClosed] = joinedInfo.split('|');
      // 6 项基础元信息 + 「加入」= 7，题材 chip 会再往上加
      check('详情显示加入时间', Number(chipCount) >= 7 && joinedOk === 'true' && panelClosed === 'true', joinedInfo);
    }

    // 我的番剧行内直接调进度：+2 后显示 2 / 总话数，−1 回退，节目单保持收起
    const progInfo = await cdp.evaluate(`(async () => {
      const storedBefore = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
      const row = [...document.querySelectorAll('#grid .row')].find((c) => {
        const it = window.ANIME_DATA.find((x) => String(x.i) === c.dataset.id);
        const entry = storedBefore[c.dataset.id];
        return it && Number(it.e) >= 5 && entry && entry.s !== 'drop';
      });
      if (!row) return 'no-row';
      const id = row.dataset.id;
      const before = Number(storedBefore[id].ep) || 0;
      row.querySelector('[data-act="epplus"]').click();
      await new Promise((r) => setTimeout(r, 200));
      document.querySelector('#grid .row[data-id="' + id + '"] [data-act="epplus"]').click();
      await new Promise((r) => setTimeout(r, 200));
      const nowRow = document.querySelector('#grid .row[data-id="' + id + '"]');
      const text = nowRow.querySelector('.cprog .epin').value;
      const entry = JSON.parse(localStorage.getItem('yuc_my_anime_v1'))[id];
      const panelClosed = document.getElementById('program').hidden;
      nowRow.querySelector('[data-act="epminus"]').click();
      await new Promise((r) => setTimeout(r, 200));
      const entry2 = JSON.parse(localStorage.getItem('yuc_my_anime_v1'))[id];
      return [before, entry.ep, entry.s, Number(text) === before + 2,
        panelClosed, entry2.ep].join('|');
    })()`);
    const progParts = progInfo.split('|');
    check(
      '我的番剧行内可直接设置观看进度',
      progParts.length === 6 && Number(progParts[1]) === Number(progParts[0]) + 2 &&
        progParts[2] === 'doing' && progParts[3] === 'true' && progParts[4] === 'true' &&
        Number(progParts[5]) === Number(progParts[0]) + 1,
      progInfo,
    );

    // 切回全库检索，准备验证深链与分享
    await cdp.evaluate("document.querySelector('.navitem[data-tab=\"all\"]').click(); true");
    await sleep(400);

    // 详情深链：打开节目单写入 d 参数
    await cdp.evaluate("document.querySelector('#grid .row .row-link').click(); true");
    await sleep(350);
    const deepOpen = await cdp.evaluate(`(() => {
      const id = String(document.getElementById('detailLink').getAttribute('href')).split('/').pop();
      const d = new URLSearchParams(location.hash.slice(1)).get('d');
      return [document.getElementById('program').hidden ? 'closed' : 'open', id, d].join('|');
    })()`);
    const deepParts = deepOpen.split('|');
    check('打开节目单写入分享深链', deepParts[0] === 'open' && deepParts[1] === deepParts[2], deepOpen);

    // 复制分享链接：按钮点击后给出提示，地址栏仍带 d 参数
    const shareInfo = await cdp.evaluate(`(async () => {
      const btn = document.getElementById('detailShare');
      if (!btn) return 'no-btn';
      btn.click();
      await new Promise((r) => setTimeout(r, 400));
      const d = new URLSearchParams(location.hash.slice(1)).get('d');
      return [btn.textContent.trim(), d ? 'has-d' : 'no-d',
        document.getElementById('toast').textContent].join('|');
    })()`);
    const shareParts = shareInfo.split('|');
    check(
      '详情可复制分享链接',
      shareParts[0] === '复制链接' && shareParts[1] === 'has-d' && /链接/.test(shareParts[2] || ''),
      shareInfo,
    );

    // 系统分享：支持 navigator.share 时优先唤起，用户取消时静默不回退复制
    const nativeShareInfo = await cdp.evaluate(`(async () => {
      const btn = document.getElementById('detailShare');
      if (!btn) return 'no-btn';
      const had = Object.prototype.hasOwnProperty.call(navigator, 'share');
      const orig = navigator.share;
      const calls = [];
      try {
        Object.defineProperty(navigator, 'share', {
          configurable: true,
          value: (data) => { calls.push(data); return Promise.resolve(); },
        });
      } catch (e) { return 'cannot-mock'; }
      btn.click();
      await new Promise((r) => setTimeout(r, 300));
      const okToast = document.getElementById('toast').textContent;
      Object.defineProperty(navigator, 'share', {
        configurable: true,
        value: () => Promise.reject(Object.assign(new Error('abort'), { name: 'AbortError' })),
      });
      btn.click();
      await new Promise((r) => setTimeout(r, 300));
      const abortToast = document.getElementById('toast').textContent;
      if (had) Object.defineProperty(navigator, 'share', { configurable: true, value: orig });
      else delete navigator.share;
      return [
        calls.length,
        calls[0] && calls[0].url === location.href ? 'url-ok' : 'url-bad',
        /分享/.test(okToast) ? 'toast-ok' : 'toast-bad',
        abortToast === okToast ? 'abort-silent' : 'abort-changed',
      ].join('|');
    })()`);
    check(
      '详情分享优先调用系统分享，取消时静默',
      nativeShareInfo === '1|url-ok|toast-ok|abort-silent',
      nativeShareInfo,
    );

    await cdp.send('Page.reload');
    let deepRestored = null;
    for (let i = 0; i < 40; i += 1) {
      try {
        deepRestored = await cdp.evaluate(`(() => {
          const d = new URLSearchParams(location.hash.slice(1)).get('d');
          const id = String(document.getElementById('detailLink').getAttribute('href')).split('/').pop();
          return [document.getElementById('program').hidden ? 'closed' : 'open', id, d].join('|');
        })()`);
        if (String(deepRestored).startsWith('open')) break;
      } catch {}
      await sleep(250);
    }
    check(
      '刷新后深链直接打开节目单',
      deepRestored === 'open|' + deepParts[1] + '|' + deepParts[1],
      String(deepRestored),
    );

    // 相似推荐：同类型同地区最多 4 部，点击可切换详情
    const simInfo = await cdp.evaluate(`(() => {
      const cards = [...document.querySelectorAll('#detailSimilar .sim-card')];
      const cur = String(document.getElementById('detailLink').getAttribute('href')).split('/').pop();
      const ids = cards.map((c) => c.dataset.sim);
      const before = document.getElementById('modalTitle').textContent;
      if (cards.length) cards[0].click();
      const after = document.getElementById('modalTitle').textContent;
      const next = String(document.getElementById('detailLink').getAttribute('href')).split('/').pop();
      return [cards.length, ids.indexOf(cur) < 0, cards.length > 0 && after !== before,
        cards.length > 0 && next !== cur, next === ids[0]].join('|');
    })()`);
    const simParts = simInfo.split('|');
    check(
      '详情内相似番剧可跳转',
      Number(simParts[0]) > 0 && Number(simParts[0]) <= 4 && simParts[1] === 'true' &&
        simParts[2] === 'true' && simParts[3] === 'true' && simParts[4] === 'true',
      simInfo,
    );

    await cdp.evaluate("document.getElementById('modalClose').click(); true");
    await sleep(250);
    const deepClosed = await cdp.evaluate(
      "[document.getElementById('program').hidden, /(?:^|[#&])d=/.test(location.hash)].join('|')",
    );
    check('关闭节目单后移除深链参数', deepClosed === 'true|false', deepClosed);

    // 无障碍：toast 为 live region
    const toastRole = await cdp.evaluate(
      "[document.getElementById('toast').getAttribute('role'), document.getElementById('toast').getAttribute('aria-live')].join('|')",
    );
    check('提示区域是无障碍 live region', toastRole === 'status|polite', toastRole);

    // 节目单不是浮层：按设计不锁背景、不设焦点陷阱（它和版面是同一张纸）。
    // 这里只验「Esc 收起并把焦点还给触发行」这条仍然成立。
    const focusInfo = await cdp.evaluate(`(() => {
      const link = document.querySelector('#grid .row .row-link');
      link.focus();
      link.click();
      const opened = !document.getElementById('program').hidden;
      const bodyLocked = document.body.classList.contains('modal-open') ||
        document.querySelector('main').hasAttribute('inert');
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return [opened, bodyLocked, document.activeElement === link,
        document.getElementById('program').hidden].join('|');
    })()`);
    check('节目单 Esc 收起并归还焦点（不锁背景）', focusInfo === 'true|false|true|true', focusInfo);

    // 跳转链接：Tab 首个入口，激活后焦点进入条目区
    const skipInfo = await cdp.evaluate(`(() => {
      const link = document.getElementById('skipLink');
      link.focus();
      const rect = link.getBoundingClientRect();
      const visible = document.activeElement === link && rect.left >= 0 && rect.width > 0;
      link.click();
      const target = document.getElementById('schedule').hidden
        ? document.getElementById('grid') : document.getElementById('schedule');
      return [visible, document.activeElement === target].join('|');
    })()`);
    check('跳转链接可把焦点移到条目区', skipInfo === 'true|true', skipInfo);

    // 外观设置：改版后只剩字号（密度与动效已移除），入口在报头工具栏
    const settingsInfo = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      document.querySelector('#toolbar [data-tool="settings"]').click();
      await wait(200);
      const modal = document.getElementById('settingsModal');
      const open = !modal.hidden;
      const before = parseFloat(getComputedStyle(document.body).fontSize);
      document.querySelector('#fontSeg [data-font="lg"]').click();
      await wait(150);
      const after = parseFloat(getComputedStyle(document.body).fontSize);
      const storedFont = JSON.parse(localStorage.getItem('yuc_settings_v1') || '{}').font;
      const active = document.querySelector('#fontSeg [data-font="lg"]').classList.contains('active');
      const pressed = document.querySelector('#fontSeg [data-font="lg"]').getAttribute('aria-pressed');
      document.querySelector('#fontSeg [data-font="md"]').click();
      await wait(150);
      document.getElementById('settingsClose').click();
      await wait(150);
      return [open, after > before, storedFont, active, pressed, modal.hidden,
        document.documentElement.getAttribute('data-font')].join('|');
    })()`);
    check(
      '字号设置生效并持久化',
      settingsInfo === 'true|true|lg|true|true|true|md',
      settingsInfo,
    );

    // 另一标签页改了设置：本页要跟着应用。设置是「本机」偏好（localStorage），
    // 同一台设备的两个窗口不该显示两套字号——storage 事件是唯一的通知渠道。
    const settingsCrossTab = await cdp.evaluate(`(() => {
      const before = parseFloat(getComputedStyle(document.body).fontSize);
      localStorage.setItem('yuc_settings_v1', JSON.stringify({ font: 'lg' }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'yuc_settings_v1', storageArea: localStorage }));
      const after = parseFloat(getComputedStyle(document.body).fontSize);
      const out = [after > before, document.documentElement.getAttribute('data-font')].join('|');
      // 还原成默认值，别把后面的用例带偏
      localStorage.setItem('yuc_settings_v1', JSON.stringify({ font: 'md' }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'yuc_settings_v1', storageArea: localStorage }));
      return out;
    })()`);
    check('另一标签页改设置后本页跟着应用', settingsCrossTab === 'true|lg', settingsCrossTab);

    // 设置弹窗：打开后焦点进入弹窗，Tab 循环，Esc 关闭并归焦到工具栏按钮
    const settingsFocus = await cdp.evaluate(`(() => {
      const trigger = document.querySelector('#toolbar [data-tool="settings"]');
      trigger.click();
      const modal = document.getElementById('settingsModal');
      const nodes = [...modal.querySelectorAll('button')].filter((b) => b.offsetParent !== null);
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      const opened = !modal.hidden;
      const focusInside = document.activeElement === first;
      last.focus();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
      const wrapped = document.activeElement === first;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return [opened, focusInside, wrapped, modal.hidden, document.activeElement === trigger].join('|');
    })()`);
    check(
      '设置弹窗 Tab 循环且 Esc 后焦点归位',
      settingsFocus === 'true|true|true|true|true',
      settingsFocus,
    );


    // 分批渲染：全库检索 1 万多条先渲染 240 条，点「显示更多」补齐
    await cdp.evaluate("document.querySelector('.navitem[data-tab=\"all\"]').click(); true");
    await sleep(700);
    const pagingStart = await cdp.evaluate(`(() => {
      const total = Number(document.getElementById('resultbar').querySelector('b').textContent);
      return [total, document.querySelectorAll('#grid .row').length,
        document.getElementById('loadMore').hidden ? 'hidden' : 'shown',
        document.getElementById('loadMoreBtn').textContent].join('|');
    })()`);
    const totalAll = Number(pagingStart.split('|')[0]);
    check(
      '大结果集分批渲染首屏 240 部',
      pagingStart === totalAll + '|240|shown|还有 ' + (totalAll - 240) + ' 部，显示更多',
      pagingStart,
    );

    // 点「显示更多」逐批追加，直到隐藏为止（条数变多后可能需要点多次）
    const pagingEndRaw = await cdp.evaluate(`(async () => {
      let guard = 0;
      while (!document.getElementById('loadMore').hidden && guard < 100) {
        document.getElementById('loadMoreBtn').click();
        guard += 1;
        await new Promise((r) => setTimeout(r, 120));
      }
      return [document.querySelectorAll('#grid .row').length,
        document.getElementById('loadMore').hidden, guard].join('|');
    })()`);
    {
      const [rows, hidden, rounds] = pagingEndRaw.split('|');
      const ok =
        totalAll > 240 &&
        Number(rows) === totalAll &&
        hidden === 'true' &&
        Number(rounds) >= 1;
      check('点击显示更多补齐剩余条目', ok, pagingEndRaw);
    }

    // 空结果：显示「清除筛选条件」，点击后恢复列表
    await cdp.evaluate(`(() => {
      const input = document.getElementById('search');
      input.value = 'zzzz-no-such-anime';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(500);
    const emptyState = await cdp.evaluate(`(() => {
      const empty = document.getElementById('empty');
      const btn = document.getElementById('resetFilters');
      return [empty.hidden ? 'hidden' : 'shown', btn ? btn.textContent : ''].join('|');
    })()`);
    check('无结果时显示清除筛选按钮', emptyState === 'shown|清除筛选条件', emptyState);

    await cdp.evaluate("document.getElementById('resetFilters').click(); true");
    await sleep(500);
    const resetState = await cdp.evaluate(`(() => {
      return [document.getElementById('search').value,
        document.querySelectorAll('#grid .row').length > 0,
        /(?:^|[#&])q=/.test(location.hash),
        document.getElementById('empty').hidden].join('|');
    })()`);
    check('清除筛选后恢复列表', resetState === '|true|false|true', resetState);

    // 零结果恢复：给出放宽建议，点击「清除搜索」后恢复
    await cdp.evaluate(`(() => {
      const input = document.getElementById('search');
      input.value = 'zzzz-no-such-anime';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(500);
    const recoveryInfo = await cdp.evaluate(`(async () => {
      const empty = document.getElementById('empty');
      const btns = [...empty.querySelectorAll('[data-empty-action]')];
      const labels = btns.map((b) => b.textContent).join(' / ');
      const qBtn = empty.querySelector('[data-empty-kind="q"]');
      const before = document.querySelectorAll('#grid .row').length;
      if (qBtn) qBtn.click();
      await new Promise((r) => setTimeout(r, 500));
      return [before, btns.length >= 1, labels.includes('清除搜索'),
        empty.hidden, document.querySelectorAll('#grid .row').length > 0,
        document.getElementById('search').value].join('|');
    })()`);
    check(
      '零结果时给出一键放宽建议',
      recoveryInfo === '0|true|true|true|true|',
      recoveryInfo,
    );

    // 只看已收藏：全库检索可收窄到个人收藏，再点一次恢复
    const onlyMineInfo = await cdp.evaluate(`(async () => {
      const btn = document.getElementById('onlyMineBtn');
      if (!btn) return 'no-btn';
      const stored = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
      const expect = Object.keys(stored).filter((id) =>
        window.ANIME_DATA.some((v) => String(v.i) === id)).length;
      btn.click();
      await new Promise((r) => setTimeout(r, 350));
      const rows = [...document.querySelectorAll('#grid .row')];
      const on = [
        expect > 0,
        btn.getAttribute('aria-pressed'),
        rows.length === expect,
        rows.length > 0 && rows.every((r) => !!r.querySelector('.quickwant.on')),
        /(?:^|[#&])om=1(?:&|$)/.test(location.hash),
      ].join('|');
      btn.click();
      await new Promise((r) => setTimeout(r, 350));
      const off = [
        btn.getAttribute('aria-pressed'),
        document.querySelectorAll('#grid .row').length >= expect,
        /(?:^|[#&])om=0(?:&|$)/.test(location.hash),
      ].join('|');
      return [on, off].join('#');
    })()`);
    check(
      '只看已收藏可收窄并恢复列表',
      onlyMineInfo === 'true|true|true|true|true#false|true|true',
      onlyMineInfo,
    );

    // 只看高分：收窄到 8.0 分以上，再点一次恢复
    const highScoreInfo = await cdp.evaluate(`(async () => {
      const before = document.querySelectorAll('#grid .row').length;
      const expectHigh = window.ANIME_DATA.filter((x) => Number(x.s) >= 8).length;
      const btn = document.getElementById('highScoreBtn');
      if (!btn) return 'no-btn';
      btn.click();
      await new Promise((r) => setTimeout(r, 400));
      const rows = [...document.querySelectorAll('#grid .row')];
      // 行内评分在 .row-num 里：「8.5 · 12话 · TV」
      // 评分是 .row-num 里的第一个 .m-item（Phase 3 去掉了「·」串，项间改用 CSS 竖线）：不再靠分隔符切串
      const scores = rows.map((r) => Number((((r.querySelector('.row-num .m-item') || {}).textContent) || '').trim()) || 0);
      const on = [
        btn.getAttribute('aria-pressed'),
        expectHigh > 0 && rows.length === Math.min(240, expectHigh),
        rows.length > 0 && scores.every((v) => v >= 8),
        /(?:^|[#&])hs=1(?:&|$)/.test(location.hash),
      ].join('|');
      btn.click();
      await new Promise((r) => setTimeout(r, 400));
      const off = [
        btn.getAttribute('aria-pressed'),
        document.querySelectorAll('#grid .row').length === before,
        /(?:^|[#&])hs=0(?:&|$)/.test(location.hash),
      ].join('|');
      return [on, off].join('#');
    })()`);
    check(
      '只看高分可收窄到 8.0 分以上并恢复',
      highScoreInfo === 'true|true|true|true#false|true|true',
      highScoreInfo,
    );

    // 快捷键帮助：按钮打开、Esc 关闭并归焦、? 再次打开
    const helpInfo = await cdp.evaluate(`(() => {
      const help = document.getElementById('help');
      const btn = document.getElementById('helpBtn');
      btn.click();
      const opened = help.hidden ? 0 : document.querySelectorAll('#help li').length;
      const focusInside = document.activeElement === document.getElementById('helpClose');
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      const closedByEsc = help.hidden && document.activeElement === btn;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '?', bubbles: true }));
      const openedByKey = !help.hidden;
      document.getElementById('helpClose').click();
      return [opened, closedByEsc, openedByKey, help.hidden, focusInside].join('|');
    })()`);
    check('快捷键帮助可打开与关闭', helpInfo === '6|true|true|true|true', helpInfo);

    // 方向键在条目间移动焦点（roving tabindex；事件挂在条目区，不是 document）
    const navInfo = await cdp.evaluate(`(() => {
      const links = [...document.querySelectorAll('#grid .row .row-link')];
      if (links.length < 2) return 'few-rows';
      links[0].focus();
      links[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      const down = document.activeElement === links[1];
      links[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
      const up = document.activeElement === links[0];
      return [links.length > 1, down, up].join('|');
    })()`);
    check('方向键可在条目间移动焦点', navInfo === 'true|true|true', navInfo);

    // ===== R8：全库检索行内「＋想看」chip 端到端行为 =====
    // R5 落地 chip、R6 修折行锯齿，但 verify 之前只断言过 .mark（而 quickWant 行已不输出 .mark），
    // 对 chip 的①加入 ②取消+撤销恢复 ③不误触打开详情 ④roving 只有 1 个 Tab 停靠点 + 基线无锯齿，
    // 四类行为零覆盖。这里补 4 条真行为断言（每条都能真红，见各 check 注释的「构造失败条件」）。

    // 先摆到全库检索的干净默认态：清搜索词、关掉任何已按下的快捷筛选，拿到 240 行。
    const qwTarget = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      document.querySelector('.navitem[data-tab="all"]').click();
      await wait(200);
      const inp = document.getElementById('search');
      if (inp.value) { inp.value = ''; inp.dispatchEvent(new Event('input', { bubbles: true })); }
      ['unseenBtn', 'watchingBtn', 'holdBtn', 'hideMineBtn', 'onlyMineBtn', 'highScoreBtn'].forEach((id) => {
        const b = document.getElementById(id);
        if (b && b.getAttribute('aria-pressed') === 'true') b.click();
      });
      await wait(500);
      const rows = [...document.querySelectorAll('#grid .row.qw')];
      const target = rows.find((r) => {
        const c = r.querySelector('.quickwant');
        return c && c.getAttribute('aria-pressed') === 'false';
      });
      return target ? target.dataset.id : '';
    })()`);

    // ① 加入：点第一行未收藏的 .quickwant → chip 变勾选态、aria-label 含「取消」、存储状态为想看。
    //   失败条件：把 quickWant 分支恢复成输出 .mark 而不给 .quickwant.on / aria-pressed，或 quickWant() 写成不落库。
    const qwAddInfo = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const id = ${JSON.stringify(qwTarget)};
      const row = document.querySelector('#grid .row[data-id="' + id + '"]');
      if (!row) return 'no-row';
      const before = row.querySelector('.quickwant').getAttribute('aria-pressed');
      row.querySelector('.quickwant').click();
      await wait(300);
      const row2 = document.querySelector('#grid .row[data-id="' + id + '"]');
      const chip2 = row2 ? row2.querySelector('.quickwant') : null;
      const on = chip2 ? chip2.classList.contains('on') : false;
      const pressed = chip2 ? chip2.getAttribute('aria-pressed') : '';
      const label = chip2 ? (chip2.getAttribute('aria-label') || '') : '';
      const stored = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}')[id];
      const status = stored && stored.s;
      const detailOpen = !document.getElementById('program').hidden;
      const hash = location.hash;
      return [before, on, pressed, /取消/.test(label), status, detailOpen, hash].join('|');
    })()`);
    const qwAddParts = String(qwAddInfo).split('|');
    check(
      '行内想看：点击加入想看（chip 勾选态 + aria-label 含取消 + 存储为想看）',
      qwAddParts[0] === 'false' && qwAddParts[1] === 'true' && qwAddParts[2] === 'true' &&
        qwAddParts[3] === 'true' && qwAddParts[4] === 'want',
      qwAddInfo,
    );

    // ③ 不误触开详情：点 chip 后详情面板仍 hidden、hash 未变成详情路由（#d=）。
    //   失败条件：把 chip 的点击当成行点击（去掉 data-act 委托里的 return / 把 chip 做成 <a href="#d=…">）。
    check(
      '行内想看：点 chip 不误触打开详情',
      qwAddParts[5] === 'false' && !/#d=/.test(qwAddParts[6] || ''),
      `detailHidden=${qwAddParts[5]} hash=${qwAddParts[6]}`,
    );

    // ② 取消 + 撤销恢复：再点一次回到未收藏态（aria-pressed=false 且文案回到「＋想看」），
    //   再点 toast 里的撤销 → 又变回勾选态。
    //   失败条件：把 quickWant() 已收藏分支写成「只渲染不落库」或 toast 撤销回调不 restore，则第二段变红。
    const qwCancelInfo = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const id = ${JSON.stringify(qwTarget)};
      const row = document.querySelector('#grid .row[data-id="' + id + '"]');
      if (!row) return 'no-row';
      row.querySelector('.quickwant').click();
      await wait(300);
      const row2 = document.querySelector('#grid .row[data-id="' + id + '"]');
      const chip2 = row2 ? row2.querySelector('.quickwant') : null;
      const pressedOff = chip2 ? chip2.getAttribute('aria-pressed') : '';
      const textOff = chip2 ? chip2.textContent : '';
      const gone = !JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}')[id];
      const undo = document.getElementById('toastAct');
      if (undo) undo.click();
      await wait(350);
      const row3 = document.querySelector('#grid .row[data-id="' + id + '"]');
      const chip3 = row3 ? row3.querySelector('.quickwant') : null;
      const pressedUndo = chip3 ? chip3.getAttribute('aria-pressed') : '';
      const back = !!JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}')[id];
      return [pressedOff, /想看/.test(textOff), gone, pressedUndo, back].join('|');
    })()`);
    check(
      '行内想看：再点取消并可撤销恢复',
      qwCancelInfo === 'false|true|true|true|true',
      qwCancelInfo,
    );

    // ④ roving（全库 240 行只有 1 个 chip 带 tabindex=0，其余 -1）+ 基线无锯齿
    //   （前 20 行 chip 的 top 相邻差 max-min ≤ 4px）。chip 绝对定位在行右上角（top:8），
    //   其 top 差 = 行间距；若 chip 回退成 flow 内元素，长标题行会把 chip 挤到第二行 → top 跳变。
    //   失败条件：删掉 syncQuickTabs（roving 全变 -1 或全 0）；或回退 R6 的绝对定位 → 基线锯齿变红。
    const qwGeoInfo = await cdp.evaluate(`(() => {
      const chips = [...document.querySelectorAll('#grid .row.qw .quickwant')];
      const tab0 = chips.filter((c) => c.getAttribute('tabindex') === '0').length;
      const tabm1 = chips.filter((c) => c.getAttribute('tabindex') === '-1').length;
      const tops = [...document.querySelectorAll('#grid .row.qw')].slice(0, 20).map((r) => {
        const c = r.querySelector('.quickwant');
        return c ? c.getBoundingClientRect().top : null;
      }).filter((v) => v !== null);
      let maxDiff = 0, minDiff = Infinity;
      for (let i = 1; i < tops.length; i += 1) {
        const d = tops[i] - tops[i - 1];
        if (d > maxDiff) maxDiff = d;
        if (d < minDiff) minDiff = d;
      }
      const span = tops.length > 1 ? (maxDiff - minDiff) : 999;
      return [chips.length, tab0, tabm1, tops.length, span.toFixed(1)].join('|');
    })()`);
    const qwGeo = String(qwGeoInfo).split('|');
    check(
      '行内想看：roving 只留 1 个 Tab 停靠点 + 前 20 行基线无锯齿',
      qwGeo[0] === '240' && qwGeo[1] === '1' && qwGeo[2] === String(Number(qwGeo[0]) - 1) &&
        Number(qwGeo[4]) <= 4,
      qwGeoInfo,
    );

    // 收尾：把目标行恢复成未收藏态，让「我的番剧」回到本块之前的集合，
    // 否则这条刚加入的「想看」会排进 STATUS_ORDER 第一组、抢占后续用例的 rows[0]。
    await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const id = ${JSON.stringify(qwTarget)};
      const row = document.querySelector('#grid .row[data-id="' + id + '"]');
      const chip = row && row.querySelector('.quickwant');
      if (chip && chip.getAttribute('aria-pressed') === 'true') {
        chip.click();
        await wait(250);
      }
      return true;
    })()`);

    // 节目单内上一部 / 下一部：按当前筛选结果顺序移动
    const detailNavInfo = await cdp.evaluate(`(() => {
      document.querySelector('.navitem[data-tab="all"]').click();
      const rows = [...document.querySelectorAll('#grid .row')];
      if (rows.length < 2) return 'fewrows';
      const first = rows[0].dataset.id;
      const second = rows[1].dataset.id;
      rows[0].querySelector('.row-link').click();
      const prev = document.getElementById('detailPrev');
      const next = document.getElementById('detailNext');
      const visible = !document.getElementById('detailNav').hidden;
      const prevDisabled = prev.disabled;
      next.click();
      const afterNext = String(document.getElementById('detailLink').getAttribute('href')).split('/').pop();
      prev.click();
      const afterPrev = String(document.getElementById('detailLink').getAttribute('href')).split('/').pop();
      document.getElementById('modalClose').click();
      return [visible, prevDisabled, afterNext === second, afterPrev === first,
        document.getElementById('program').hidden].join('|');
    })()`);
    check('节目单内可切换上一部/下一部', detailNavInfo === 'true|true|true|true|true', detailNavInfo);

    // 我的番剧搜索无结果：文案准确，并可一键清除搜索
    const mineEmptyInfo = await cdp.evaluate(`(async () => {
      document.querySelector('.navitem[data-tab="mine"]').click();
      await new Promise((r) => setTimeout(r, 300));
      const before = document.querySelectorAll('#grid .row').length;
      const search = document.getElementById('search');
      search.value = 'ZZQQ不存在的番';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 500));
      const empty = document.getElementById('empty');
      const text = empty.textContent;
      const btn = document.getElementById('clearMineFilter');
      const shown = !empty.hidden;
      const accurate = /没有找到匹配的番剧/.test(text);
      if (btn) btn.click();
      await new Promise((r) => setTimeout(r, 400));
      const after = document.querySelectorAll('#grid .row').length;
      return [shown, accurate, btn ? btn.textContent : '', search.value,
        after === before && after > 0, empty.hidden].join('|');
    })()`);
    check(
      '我的番剧搜索空结果可一键清除',
      mineEmptyInfo === 'true|true|清除搜索||true|true',
      mineEmptyInfo,
    );

    // PWA：manifest 可读取，Service Worker 注册成功
    const manifestInfo = await cdp.evaluate(`(async () => {
      const link = document.querySelector('link[rel="manifest"]');
      const res = await fetch('manifest.webmanifest');
      const m = await res.json();
      return [link ? link.getAttribute('href') : '', m.name, m.display, m.start_url].join('|');
    })()`);
    check(
      'manifest 可读取且配置完整',
      manifestInfo === 'manifest.webmanifest|番剧库 · 我的追番|standalone|./',
      manifestInfo,
    );

    let swReg = false;
    for (let i = 0; i < 24; i += 1) {
      try {
        swReg = await cdp.evaluate(
          'navigator.serviceWorker.getRegistration().then(function (r) { return !!r; })',
        );
        if (swReg) break;
      } catch {}
      await sleep(250);
    }
    check('Service Worker 注册成功', swReg === true);

    // iOS 添加到主屏幕：PNG 图标、全屏 meta、状态栏样式需齐备
    const iosInfo = await cdp.evaluate(`(async () => {
      const icon = document.querySelector('link[rel="apple-touch-icon"]');
      const capable = document.querySelector('meta[name="apple-mobile-web-app-capable"]');
      const bar = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
      const themeColors = Array.from(document.querySelectorAll('meta[name="theme-color"]'));
      const types = [];
      for (const href of ['icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png']) {
        const res = await fetch(href);
        types.push(res.ok ? res.headers.get('content-type') : 'fail');
      }
      // 浅 + 暗双矩阵：浅色取 #f4f1ea（无 media 或 media=light），暗色取 #16150f 且 media 含 (prefers-color-scheme: dark)。
      // 状态栏样式保持 default（两模式通用）。用 includes 而非正则，避开 CDP evaluate 模板字符串里 \s 被吞的坑。
      const darkMedia = (m) => (m.getAttribute('media') || '').includes('dark');
      const isLight = (m) => m.getAttribute('content') === '#f4f1ea' && !darkMedia(m);
      const isDark = (m) => m.getAttribute('content') === '#16150f' && darkMedia(m);
      const barOk = bar && bar.getAttribute('content') === 'default' &&
        themeColors.some(isLight) && themeColors.some(isDark);
      return [
        barOk ? 'ok' : 'bad',
        icon ? icon.getAttribute('href') : '',
        capable ? capable.getAttribute('content') : '',
        types.join(','),
      ].join('|');
    })()`);
    check(
      'iOS 主屏幕图标与全屏配置可用',
      iosInfo === 'ok|icons/icon-180.png|yes|image/png,image/png,image/png',
      iosInfo,
    );

    // 「状态栏与浏览器配色跟随主题」随明暗主题一并移除：现在配色是固定纸色，
    // 上面那条已直接断言 theme-color 与状态栏样式的取值。

    // 本地存储被禁用时应给出明确提示
    const blocked = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: "Object.defineProperty(window, 'localStorage', { configurable: true, get: function () { throw new Error('blocked'); } });",
    });
    await cdp.send('Page.reload');
    let warnVisible = false;
    for (let i = 0; i < 20; i += 1) {
      try {
        warnVisible = await cdp.evaluate("!document.getElementById('storageWarn').hidden");
        if (warnVisible) break;
      } catch {}
      await sleep(250);
    }
    check('禁用本地存储时显示提示', warnVisible);

    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: blocked.result.identifier });
    await cdp.send('Page.reload');
    let warnHidden = null;
    for (let i = 0; i < 20; i += 1) {
      try {
        warnHidden = await cdp.evaluate("document.getElementById('storageWarn').hidden");
        if (warnHidden === true) break;
      } catch {}
      await sleep(250);
    }
    check('存储可用时不显示提示', warnHidden === true);

    // ---- v1.6 交互与可用性 ----
    // 条目行：标题是独立链接，行内工具按钮不嵌在链接里；roving tabindex 只留一个 Tab 入口
    const rowSem = await cdp.evaluate(`(() => {
      document.querySelector('.navitem[data-tab="mine"]').click();
      const r = document.querySelector('#grid .row');
      if (!r) return 'no-row';
      const link = r.querySelector('.row-link');
      const toggle = r.querySelector('[data-act="toggle"]');
      return [r.tagName, r.getAttribute('role') || '-', !!link,
        !!toggle && !link.contains(toggle),
        document.querySelectorAll('#grid .row-link[tabindex="0"]').length].join('|');
    })()`);
    check('条目语义为行 + 独立链接，操作按钮不嵌在链接内', rowSem === 'DIV|-|true|true|1', rowSem);

    // 筛选 chips：可看到当前条件并单独移除。
    // 平台筛选只在「全库检索」参与过滤：本用例必须先切回全库检索（此前的用例会把入口
    // 停在「我的番剧」），否则断言的是「我的页也显示平台 chip」这个幽灵行为。顺带反向
    // 断言：带着 platform 条件切到我的番剧时，不应再出现平台 chip。
    const chipInfo = await cdp.evaluate(`(async () => {
      document.querySelector('.navitem[data-tab="all"]').click();
      await new Promise((r) => setTimeout(r, 250));
      const sel = document.getElementById('platform');
      const opt = [...sel.options].find((o) => o.value !== 'all');
      sel.value = opt.value;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 350));
      const box = document.getElementById('filterChips');
      const chip = box.querySelector('.chip');
      const shown = !box.hidden && !!chip;
      if (chip) chip.querySelector('button').click();
      await new Promise((r) => setTimeout(r, 350));
      const afterRemove = [document.getElementById('platform').value, box.hidden];
      // 真正带着 platform 条件切到我的番剧（只改 select.value 不会改 state，必须派发
      // change 才复现「从全库检索带条件切过来」的场景），平台 chip 不应出现。
      sel.value = opt.value;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 350));
      document.querySelector('.navitem[data-tab="mine"]').click();
      await new Promise((r) => setTimeout(r, 300));
      const minePlatformChips = [...box.querySelectorAll('.chip')]
        .filter((c) => c.textContent.indexOf('平台') >= 0).length;
      // 复位：回到全库检索并清掉平台条件，避免污染后续用例
      document.querySelector('.navitem[data-tab="all"]').click();
      await new Promise((r) => setTimeout(r, 250));
      sel.value = 'all';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 350));
      return [shown, afterRemove[0], afterRemove[1], minePlatformChips].join('|');
    })()`);
    check('已启用筛选用 chips 展示并可移除，且我的番剧不显示无效平台 chip',
      chipInfo === 'true|all|true|0', chipInfo);

    // 移出后可撤销（行内工具只在「我的番剧」）
    const undoInfo = await cdp.evaluate(`(async () => {
      document.querySelector('.navitem[data-tab="mine"]').click();
      await new Promise((r) => setTimeout(r, 300));
      const row = document.querySelector('#grid .row');
      if (!row) return 'no-row';
      const id = row.dataset.id;
      row.querySelector('[data-act="toggle"]').click();
      await new Promise((r) => setTimeout(r, 250));
      const btn = document.getElementById('toastAct');
      const hasUndo = !!btn;
      if (btn) btn.click();
      await new Promise((r) => setTimeout(r, 300));
      const restored = !!JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}')[id];
      const back = document.querySelector('#grid .row[data-id="' + id + '"]');
      if (back) back.querySelector('[data-act="toggle"]').click();
      await new Promise((r) => setTimeout(r, 200));
      return [hasUndo, restored].join('|');
    })()`);
    check('移出番剧支持撤销', undoInfo === 'true|true', undoInfo);

    // 直接输入集数
    const epInfo = await cdp.evaluate(`(async () => {
      document.querySelector('.navitem[data-tab="mine"]').click();
      await new Promise((r) => setTimeout(r, 350));
      const row = document.querySelector('#grid .row');
      if (!row) return 'no-row';
      const id = row.dataset.id;
      const input = row.querySelector('.epin');
      const before = Number(input.value) || 0;
      input.value = String(before + 3);
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 350));
      const after = JSON.parse(localStorage.getItem('yuc_my_anime_v1'))[id].ep;
      return [after === before + 3].join('|');
    })()`);
    check('行内可直接输入已看集数', epInfo === 'true', epInfo);

    // 批量操作 + 撤销
    const bulkInfo = await cdp.evaluate(`(async () => {
      document.querySelector('.navitem[data-tab="mine"]').click();
      await new Promise((r) => setTimeout(r, 300));
      document.getElementById('bulkBtn').click();
      await new Promise((r) => setTimeout(r, 200));
      const ids = [...document.querySelectorAll('#grid .row')].slice(0, 2).map((c) => c.dataset.id);
      ids.forEach((id) => {
        const c = document.querySelector('#grid .row[data-id="' + id + '"]');
        if (c) c.click();
      });
      await new Promise((r) => setTimeout(r, 250));
      const count = document.getElementById('bulkCount').textContent;
      const barShown = !document.getElementById('bulkBar').hidden;
      document.querySelector('[data-bulk="done"]').click();
      await new Promise((r) => setTimeout(r, 300));
      const stored = JSON.parse(localStorage.getItem('yuc_my_anime_v1'));
      const allDone = ids.every((id) => stored[id] && stored[id].s === 'done');
      const undo = document.getElementById('toastAct');
      if (undo) undo.click();
      await new Promise((r) => setTimeout(r, 350));
      return [barShown, count.indexOf('2') >= 0, allDone, !!undo].join('|');
    })()`);
    check('我的番剧支持批量选择与操作', bulkInfo === 'true|true|true|true', bulkInfo);

    // 这条用例会把状态摆成「全字段非默认」，后面的用例默认从干净的默认态开始：
    // 清掉视图与偏好、抹掉 hash 后重载，回到首屏默认状态
    await cdp.evaluate("localStorage.removeItem('yuc_views_v1'); localStorage.removeItem('yuc_prefs_v1'); history.replaceState(null, '', location.pathname); true");
    await cdp.send('Page.reload');
    for (let i = 0; i < 80; i += 1) {
      try { if (await cdp.evaluate('window.__FULL_DATA_READY === true')) break; } catch {}
      await sleep(250);
    }

    // 拼音首字母搜索
    const pyInfo = await cdp.evaluate(`(async () => {
      document.querySelector('.navitem[data-tab="all"]').click();
      await new Promise((r) => setTimeout(r, 300));
      const item = window.ANIME_DATA.find((x) => x.py && x.py.length >= 4);
      if (!item) return 'no-py';
      const q = item.py.slice(0, 3);
      const input = document.getElementById('search');
      input.value = q;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 500));
      const found = [...document.querySelectorAll('#grid .row')].some((c) => c.dataset.id === String(item.i));
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 300));
      return [found, q].join('|');
    })()`);
    check('支持拼音首字母搜索', pyInfo.startsWith('true|'), pyInfo);

    // 「更多」菜单已随改版移除：导出/导入/同步/设置/检查更新改成报头工具栏的按钮。

    const updateCheck = await cdp.evaluate(`(async () => {
      const old = window.fetch;
      window.fetch = async () => ({ ok: true, text: async () => '<meta name="version" content="9.9.9">' });
      document.querySelector('#toolbar [data-tool="check-update"]').click();
      await new Promise((r) => setTimeout(r, 200));
      const msg = document.getElementById('toast').textContent;
      const act = document.getElementById('toastAct');
      const hasAction = !!act && act.textContent === '刷新';
      window.fetch = old;
      document.getElementById('toast').classList.remove('show');
      return [msg.includes('9.9.9'), hasAction].join('|');
    })()`);
    check('检查更新可发现新版本', updateCheck === 'true|true', updateCheck);

    // 移动端横向溢出检查
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await sleep(500);
    const overflow = await cdp.evaluate('document.documentElement.scrollWidth - window.innerWidth');
    check('移动端无横向溢出', overflow <= 1, `溢出 ${overflow}px`);
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    await sleep(300);

    // 节目单内 ←/→：焦点在节目单里时连续浏览上一部 / 下一部（栏外的 ←/→ 是翻版）
    const detailArrowInfo = await cdp.evaluate(`(async () => {
      const rows = [...document.querySelectorAll('#grid .row')];
      if (rows.length < 2) return 'few-rows';
      const first = rows[0].dataset.id;
      const second = rows[1].dataset.id;
      rows[0].querySelector('.row-link').click();
      await new Promise((r) => setTimeout(r, 300));
      const panel = document.getElementById('program');
      const navVisible = !document.getElementById('detailNav').hidden;
      const prevDisabled = document.getElementById('detailPrev').disabled;
      panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      await new Promise((r) => setTimeout(r, 300));
      const afterRight = String(document.getElementById('detailLink').getAttribute('href')).split('/').pop();
      panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
      await new Promise((r) => setTimeout(r, 300));
      const afterLeft = String(document.getElementById('detailLink').getAttribute('href')).split('/').pop();
      const stillOpen = !panel.hidden;
      document.getElementById('modalClose').click();
      await new Promise((r) => setTimeout(r, 200));
      return [navVisible, prevDisabled, afterRight === second, afterLeft === first, stillOpen].join('|');
    })()`);
    check(
      '节目单内方向键可切换上一部/下一部',
      detailArrowInfo === 'true|true|true|true|true',
      detailArrowInfo,
    );

    // 我的番剧不受全部番剧页隐藏的平台筛选影响
    const hiddenFilterSeed = await cdp.evaluate(`(() => {
      const byP = {};
      window.ANIME_DATA.forEach((x) => {
        const p = x.p || '';
        if (p && !byP[p]) byP[p] = x;
      });
      const ps = Object.keys(byP);
      if (ps.length < 2) return '';
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify({
        [String(byP[ps[0]].i)]: { s: 'done', t: Date.now(), ep: 0, r: 0 },
        [String(byP[ps[1]].i)]: { s: 'done', t: Date.now() + 1, ep: 0, r: 0 },
      }));
      return ps[0];
    })()`);
    await cdp.send('Page.reload');
    await sleep(1600);
    const hiddenFilterInfo = await cdp.evaluate(`(async () => {
      const p = ${JSON.stringify(hiddenFilterSeed)};
      document.querySelector('.navitem[data-tab="all"]').click();
      const sel = document.getElementById('platform');
      sel.value = p;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 400));
      document.querySelector('.navitem[data-tab="mine"]').click();
      await new Promise((r) => setTimeout(r, 500));
      const cards = document.querySelectorAll('#grid .row').length;
      return [cards === 2, sel.value === p,
        getComputedStyle(document.getElementById('filters')).display === 'none'].join('|');
    })()`);
    check(
      '我的番剧不受隐藏的平台筛选影响',
      hiddenFilterInfo === 'true|true|true',
      hiddenFilterInfo,
    );

    // 搜索框 Esc：一键清空关键词并恢复列表
    const escClearInfo = await cdp.evaluate(`(async () => {
      document.querySelector('.navitem[data-tab="all"]').click();
      const sel = document.getElementById('platform');
      sel.value = 'all';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      const search = document.getElementById('search');
      search.value = '';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 450));
      const base = document.querySelectorAll('#grid .row').length;
      const item = window.ANIME_DATA.find((x) => x.cn && x.cn.length >= 3);
      const title = String((item && (item.cn || item.n)) || '');
      search.value = title;
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 450));
      const filtered = document.querySelectorAll('#grid .row').length;
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 450));
      const after = document.querySelectorAll('#grid .row').length;
      return [filtered > 0 && filtered < base, search.value === '',
        after === base, /(?:^|[#&])q=/.test(location.hash)].join('|');
    })()`);
    check(
      '搜索框 Esc 可清空关键词并恢复列表',
      escClearInfo === 'true|true|true|false',
      escClearInfo,
    );

    // 常驻「清除筛选」：有筛选时出现，一键恢复默认并隐藏
    const clearFiltersInfo = await cdp.evaluate(`(async () => {
      document.querySelector('.navitem[data-tab="all"]').click();
      const search = document.getElementById('search');
      search.value = '';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 300));
      const platform = document.getElementById('platform');
      const region = document.getElementById('region');
      const pOpt = [...platform.options].find((o) => o.value !== 'all');
      const rOpt = [...region.options].find((o) => o.value !== 'all');
      if (!pOpt || !rOpt) return 'no-option';
      platform.value = pOpt.value;
      platform.dispatchEvent(new Event('change', { bubbles: true }));
      region.value = rOpt.value;
      region.dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('highScoreBtn').click();
      await new Promise((r) => setTimeout(r, 400));
      const btn = document.getElementById('clearFiltersBtn');
      const shown = !btn.hidden;
      const label = btn.textContent;
      btn.click();
      await new Promise((r) => setTimeout(r, 400));
      const hashOk = /(?:^|[#&])f=all(?:&|$)/.test(location.hash) &&
        /(?:^|[#&])r=all(?:&|$)/.test(location.hash) &&
        /(?:^|[#&])hs=0(?:&|$)/.test(location.hash) &&
        !/(?:^|[#&])q=/.test(location.hash);
      return [shown, label, platform.value, region.value,
        document.getElementById('highScoreBtn').getAttribute('aria-pressed'),
        btn.hidden, document.getElementById('search').value,
        hashOk, document.querySelectorAll('#grid .row').length > 0].join('|');
    })()`);
    check(
      '有筛选时显示清除筛选，一键恢复默认',
      clearFiltersInfo === 'true|清除筛选（3）|all|all|false|true||true|true',
      clearFiltersInfo,
    );

    // 节目单内季度跳转：点元信息里的季度按钮，番组表翻到该年该季
    const seasonJumpInfo = await cdp.evaluate(`(async () => {
      document.querySelector('.navitem[data-tab="all"]').click();
      await new Promise((r) => setTimeout(r, 300));
      const search = document.getElementById('search');
      search.value = '';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 300));
      const row = document.querySelector('#grid .row');
      if (!row) return 'no-row';
      const id = row.dataset.id;
      const item = window.ANIME_DATA.find((x) => String(x.i) === id);
      if (!item || !item.d) return 'no-date';
      const year = String(String(item.d).slice(0, 4));
      const month = Number(String(item.d).slice(5, 7));
      const q = String(month <= 3 ? 1 : month <= 6 ? 4 : month <= 9 ? 7 : 10);
      row.querySelector('.row-link').click();
      await new Promise((r) => setTimeout(r, 350));
      const jump = document.querySelector('#detailMeta [data-jump]');
      const label = jump ? jump.textContent : '';
      if (jump) jump.click();
      await new Promise((r) => setTimeout(r, 500));
      const params = new URLSearchParams(location.hash.slice(1));
      return [
        !!jump,
        jump && jump.dataset.jump === year + '-' + q,
        label.indexOf(year + ' 年') >= 0,
        document.querySelector('.navitem[data-tab="season"]').getAttribute('aria-pressed'),
        !document.getElementById('schedule').hidden,
        document.getElementById('editionTitle').textContent.indexOf(year + ' 年 ' + q + ' 月') >= 0,
        params.get('y') === year,
        params.get('s') === q,
        document.querySelectorAll('#schedule .row').length > 0,
      ].join('|');
    })()`);
    check(
      '节目单内季度可一键跳转',
      seasonJumpInfo === 'true|true|true|true|true|true|true|true|true',
      seasonJumpInfo,
    );

    // iOS 安全区：viewport-fit=cover 配合 env(safe-area-inset-*) 避免刘海/小白条遮挡
    const safeAreaInfo = await cdp.evaluate(`(() => {
      const meta = document.querySelector('meta[name="viewport"]').getAttribute('content') || '';
      let css = '';
      for (const sheet of document.styleSheets) {
        try {
          for (const rule of sheet.cssRules) css += rule.cssText + '\\n';
        } catch {}
      }
      return [
        /viewport-fit=cover/.test(meta),
        css.includes('env(safe-area-inset-top'),
        css.includes('env(safe-area-inset-bottom'),
        css.includes('env(safe-area-inset-left'),
      ].join('|');
    })()`);
    check('iOS 安全区适配（viewport-fit 与安全区内边距）', safeAreaInfo === 'true|true|true|true', safeAreaInfo);

    // 回到顶部：滚动超过一屏后出现，点击平滑回顶并自动隐藏
    // 该项依赖真实 scroll 事件与 requestAnimationFrame 回调；窗口被遮挡时页面转为
    // visibilityState=hidden，浏览器不派发 scroll 也不跑 rAF，会导致误报失败，故先切到前台
    await cdp.send('Page.bringToFront');
    await sleep(200);
    const toTopInfo = await cdp.evaluate(`(async () => {
      const btn = document.getElementById('toTop');
      if (!btn) return 'no-btn';
      const initHidden = btn.hidden;
      document.querySelector('.navitem[data-tab="all"]').click();
      await new Promise((r) => setTimeout(r, 300));
      const y = [...document.querySelectorAll('#years .pill')].find((b) => b.dataset.year === '2024');
      const s = [...document.querySelectorAll('#seasons .pill')].find((b) => b.dataset.season === 'all');
      if (y) y.click();
      if (s) s.click();
      await new Promise((r) => setTimeout(r, 450));
      window.scrollTo(0, 1200);
      await new Promise((r) => setTimeout(r, 300));
      const scrolled = window.scrollY > 600;
      const shown = !btn.hidden && btn.getBoundingClientRect().width > 0;
      btn.click();
      await new Promise((r) => setTimeout(r, 900));
      return [initHidden, scrolled, shown, window.scrollY < 20, btn.hidden].join('|');
    })()`);
    check('回到顶部按钮随滚动出现并在回顶后隐藏', toTopInfo === 'true|true|true|true|true', toTopInfo);

    // 导入备份：有效条目正常写入，未知条目计入「跳过」提示
    await cdp.evaluate("localStorage.removeItem('yuc_my_anime_v1')");
    await cdp.send('Page.reload');
    await sleep(1600);
    const importSkipInfo = await cdp.evaluate(`(async () => {
      const item = window.ANIME_DATA.find((x) => Number(x.e) > 0);
      if (!item) return 'no-data';
      const payload = { app: 'yuc-anime-list', version: 2, items: [
        { id: Number(item.i), status: 'doing', ep: 1, rating: 7 },
        { id: 999999999, status: 'done' },
      ] };
      const dt = new DataTransfer();
      dt.items.add(new File([JSON.stringify(payload)], 'backup.json', { type: 'application/json' }));
      const input = document.getElementById('fileInput');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 800));
      const stored = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
      const saved = stored[String(item.i)] || {};
      return [Object.keys(stored).length, saved.s,
        document.getElementById('toast').textContent].join('|');
    })()`);
    check(
      '导入备份跳过无效条目并提示',
      // 同样只匹配文案主体（见上一条的说明）
      importSkipInfo && importSkipInfo.indexOf('1|doing|') === 0 &&
      /^导入完成：新增 1 部，合并 0 部，跳过 1 条无效记录/.test(importSkipInfo.split('|')[2] || ''),
      importSkipInfo,
    );

    // 排除词：关键词后追加「-词」可过滤掉命中条目，且排除词写入 hash
    const excludeInfo = await cdp.evaluate(`(async () => {
      const input = document.getElementById('search');
      const title = ${JSON.stringify(firstTitle)};
      const setQ = (v) => {
        input.value = v;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      };
      setQ(title);
      await new Promise((r) => setTimeout(r, 600));
      const before = document.querySelectorAll('#grid .row').length;
      const firstHit = document.querySelector('#grid .row .row-title')?.textContent || '';
      const excludedQuery = title + ' -' + title.slice(0, 2);
      setQ(excludedQuery);
      await new Promise((r) => setTimeout(r, 600));
      const after = document.querySelectorAll('#grid .row').length;
      const empty = !document.getElementById('empty').hidden;
      const hashQ = new URLSearchParams(location.hash.slice(1)).get('q') || '';
      setQ('');
      await new Promise((r) => setTimeout(r, 500));
      return [before > 0, firstHit === title, after === 0, empty, hashQ === excludedQuery].join('|');
    })()`);
    check(
      '搜索排除词可过滤命中条目',
      excludeInfo === 'true|true|true|true|true',
      excludeInfo,
    );

    // 节目单过长：桌面下它是 sticky + max-height + overflow:auto 的独立滚动区；
    // 移动端媒体查询会把 max-height 去掉、改成随页面滚动，所以这条必须在桌面视口验
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 480,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await sleep(450);
    const detailScrollInfo = await cdp.evaluate(`(async () => {
      const stored = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
      const item = window.ANIME_DATA.find((x) => x.img && Number(x.e) > 0 && !stored[String(x.i)]);
      if (!item) return 'no-item';
      const search = document.getElementById('search');
      search.value = item.cn || item.n;
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 700));
      const row = document.querySelector('#grid .row');
      if (!row) return 'no-row';
      row.querySelector('.row-link').click();
      await new Promise((r) => setTimeout(r, 450));
      // 加入我的番剧后节目单会多出状态与进度区，更贴近内容较长的真实场景
      document.getElementById('detailToggle').click();
      await new Promise((r) => setTimeout(r, 350));
      const panel = document.getElementById('program');
      const canScroll = panel.scrollHeight > panel.clientHeight;
      panel.scrollTop = 99999;
      const scrolled = panel.scrollTop > 0;
      document.getElementById('modalClose').click();
      search.value = '';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      return [canScroll, scrolled].join('|');
    })()`);
    check(
      '节目单内容过长时可滚动',
      detailScrollInfo === 'true|true',
      detailScrollInfo,
    );
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    await sleep(300);

    // 无封面：行内不渲染破损图，缩略图框留纸色底（改版后没有「番名首字占位」）
    const noCoverInfo = await cdp.evaluate(`(async () => {
      document.querySelector('.navitem[data-tab="all"]').click();
      await new Promise((r) => setTimeout(r, 350));
      const item = window.ANIME_DATA.find((x) => x.d && !x.img);
      if (!item) return 'no-item';
      const search = document.getElementById('search');
      search.value = item.cn || item.n;
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 700));
      const row = document.querySelector('#grid .row[data-id="' + item.i + '"]');
      if (!row) return 'no-row';
      const thumb = row.querySelector('.thumb');
      const img = thumb ? thumb.querySelector('img') : null;
      search.value = '';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 250));
      return [!!thumb, !!img].join('|');
    })()`);
    check('无封面条目不渲染破损图', noCoverInfo === 'true|false', noCoverInfo);

    // 隐藏已收藏：全库浏览时排除个人清单，再次点击恢复
    const hideSetup = await cdp.evaluate(`(() => {
      localStorage.removeItem('yuc_prefs_v1');
      const items = window.ANIME_DATA.filter((x) => x.d &&
        x.d.slice(0, 4) === '2020' && /^0[123]/.test(x.d.slice(5, 7))).slice(0, 2);
      if (items.length < 2) return '';
      const map = {};
      items.forEach((x, i) => { map[String(x.i)] = { s: 'done', t: Date.now() + i, ep: 0, r: 0 }; });
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify(map));
      history.replaceState(null, '', location.pathname + '#tab=all&y=2020&s=1');
      return JSON.stringify(items.map((x) => String(x.i)));
    })()`);
    await cdp.send('Page.reload');
    let hideInfo = '';
    for (let i = 0; i < 40; i += 1) {
      try {
        hideInfo = await cdp.evaluate(`(async () => {
          if (!document.querySelector('#grid .row')) return '';
          const btn = document.getElementById('hideMineBtn');
          if (!btn) return '';
          const count = () => Number((document.querySelector('#resultbar b') || {}).textContent || 0);
          const stored = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
          const before = count();
          btn.click();
          await new Promise((r) => setTimeout(r, 350));
          const after = count();
          const noCollected = [...document.querySelectorAll('#grid .row')]
            .every((c) => !stored[c.dataset.id]);
          const on = [btn.getAttribute('aria-pressed'), location.hash.indexOf('hm=1') >= 0].join('|');
          btn.click();
          await new Promise((r) => setTimeout(r, 350));
          return [before, after, noCollected, on, count(),
            btn.getAttribute('aria-pressed'), location.hash.indexOf('hm=0') >= 0].join('|');
        })()`);
        if (hideInfo) break;
      } catch {}
      await sleep(250);
    }
    let hideOk = false;
    try {
      const parts = hideInfo.split('|');
      const before = Number(parts[0]);
      hideOk = before > 2 && Number(parts[1]) === before - 2 && parts[2] === 'true' &&
        parts[3] === 'true' && parts[4] === 'true' && Number(parts[5]) === before &&
        parts[6] === 'false' && parts[7] === 'true';
    } catch {}
    check('隐藏已收藏可排除个人清单并恢复', hideOk, hideInfo);

    // 切换节目单条目时回到顶部：从相似推荐进入新番剧不沿用上一部的滚动位置。
    // 同样是桌面行为（移动端节目单不独立滚动），用矮桌面视口让内容超出 max-height
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 480,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.evaluate(`(() => {
      localStorage.removeItem('yuc_my_anime_v1');
      localStorage.removeItem('yuc_prefs_v1');
      history.replaceState(null, '', location.pathname + '#tab=all&y=2024&s=1');
      return true;
    })()`);
    await cdp.send('Page.reload');
    let switchInfo = '';
    for (let i = 0; i < 40; i += 1) {
      try {
        switchInfo = await cdp.evaluate(`(async () => {
          const row = document.querySelector('#grid .row');
          if (!row) return '';
          row.querySelector('.row-link').click();
          await new Promise((r) => setTimeout(r, 350));
          const sim = document.querySelector('#detailSimilar .sim-card');
          if (!sim) return '';
          const panel = document.getElementById('program');
          const titleBefore = document.getElementById('modalTitle').textContent;
          panel.scrollTop = 99999;
          const scrolled = panel.scrollTop > 0;
          sim.click();
          await new Promise((r) => setTimeout(r, 400));
          const titleAfter = document.getElementById('modalTitle').textContent;
          const backToTop = panel.scrollTop === 0;
          const open = !panel.hidden;
          document.getElementById('modalClose').click();
          return [scrolled, backToTop, titleBefore !== titleAfter, open].join('|');
        })()`);
        if (switchInfo) break;
      } catch {}
      await sleep(250);
    }
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    await sleep(300);
    check('切换详情条目时回到顶部', switchInfo === 'true|true|true|true', switchInfo);

    // 详情类型 / 地区标签：点击后进入对应全库筛选
    await cdp.evaluate(`(() => {
      localStorage.removeItem('yuc_my_anime_v1');
      localStorage.removeItem('yuc_prefs_v1');
      history.replaceState(null, '', location.pathname + '#tab=all&y=2024&s=1');
      return true;
    })()`);
    await cdp.send('Page.reload');
    let chipJumpInfo = '';
    for (let i = 0; i < 40; i += 1) {
      try {
        chipJumpInfo = await cdp.evaluate(`(async () => {
          const data = (window.ANIME_DATA || []).filter((x) => x.d);
          const byId = new Map(data.map((x) => [String(x.i), x]));
          const card = [...document.querySelectorAll('#grid .row')].find((c) => {
            const it = byId.get(c.dataset.id);
            return it && it.p && it.g;
          });
          if (!card) return '';
          const item = byId.get(card.dataset.id);
          const countType = data.filter((x) => x.p === item.p).length;
          card.querySelector('.row-link').click();
          await new Promise((r) => setTimeout(r, 350));
          const typeBtn = document.querySelector('#detailMeta [data-jump-type]');
          if (!typeBtn) return '';
          typeBtn.click();
          await new Promise((r) => setTimeout(r, 450));
          const typeState = [
            document.getElementById('platform').value,
            document.getElementById('region').value,
            Number((document.querySelector('#resultbar b') || {}).textContent || 0),
            decodeURIComponent(location.hash).indexOf('f=' + item.p) >= 0,
            [...document.querySelectorAll('#grid .row')]
              .every((c) => (byId.get(c.dataset.id) || {}).p === item.p),
          ].join('|');
          const card2 = [...document.querySelectorAll('#grid .row')].find((c) => {
            const it = byId.get(c.dataset.id);
            return it && it.g;
          });
          const item2 = card2 ? byId.get(card2.dataset.id) : null;
          if (!item2) return JSON.stringify({ typeState, regionState: 'no-item' });
          const countRegion2 = data.filter((x) => x.g === item2.g).length;
          card2.querySelector('.row-link').click();
          await new Promise((r) => setTimeout(r, 350));
          const regionBtn = document.querySelector('#detailMeta [data-jump-region]');
          if (!regionBtn) return JSON.stringify({ typeState, regionState: 'no-btn' });
          regionBtn.click();
          await new Promise((r) => setTimeout(r, 450));
          const regionState = [
            document.getElementById('platform').value,
            document.getElementById('region').value,
            Number((document.querySelector('#resultbar b') || {}).textContent || 0),
            decodeURIComponent(location.hash).indexOf('r=' + item2.g) >= 0,
            [...document.querySelectorAll('#grid .row')]
              .every((c) => (byId.get(c.dataset.id) || {}).g === item2.g),
          ].join('|');
          return JSON.stringify({
            p: item.p, g: item2.g, countType, countRegion: countRegion2, typeState, regionState,
          });
        })()`);
        if (chipJumpInfo) break;
      } catch {}
      await sleep(250);
    }
    let chipJumpOk = false;
    try {
      const r = JSON.parse(chipJumpInfo);
      chipJumpOk = r.typeState ===
        [r.p, 'all', String(r.countType), 'true', 'true'].join('|') &&
        r.regionState ===
        ['all', r.g, String(r.countRegion), 'true', 'true'].join('|');
    } catch {}
    check('节目单内类型与地区标签可跳转筛选', chipJumpOk, chipJumpInfo);

    // 节目单题材标签：点击后进入该题材的全库结果
    const genreJumpRaw = await cdp.evaluate(`(async () => {
      const data = window.ANIME_DATA || [];
      const byId = new Map(data.map((x) => [String(x.i), x]));
      const card = [...document.querySelectorAll('#grid .row')].find((c) => {
        const it = byId.get(c.dataset.id);
        return it && (it.tg || []).length;
      });
      if (!card) return 'no-card';
      const item = byId.get(card.dataset.id);
      const g = item.tg[0];
      const count = data.filter((x) => (x.tg || []).includes(g)).length;
      card.querySelector('.row-link').click();
      await new Promise((r) => setTimeout(r, 350));
      const btn = document.querySelector('#detailMeta [data-jump-genre="' + g + '"]');
      if (!btn) return 'no-btn';
      btn.click();
      await new Promise((r) => setTimeout(r, 450));
      const cards = [...document.querySelectorAll('#grid .row')];
      const allMatch = cards.length > 0 &&
        cards.every((c) => ((byId.get(c.dataset.id) || {}).tg || []).includes(g));
      const result = [
        document.getElementById('genre').value,
        Number((document.querySelector('#resultbar b') || {}).textContent || 0),
        decodeURIComponent(location.hash).includes('gr=' + g),
        allMatch,
      ].join('|');
      document.getElementById('genre').value = 'all';
      document.getElementById('genre').dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 300));
      return JSON.stringify({ g, count, result });
    })()`);
    let genreJumpOk = false;
    try {
      const r = JSON.parse(genreJumpRaw);
      genreJumpOk = r.result === [r.g, String(r.count), 'true', 'true'].join('|');
    } catch {}
    check('节目单内题材标签可跳转筛选', genreJumpOk, genreJumpRaw);

    // 累计改动后应主动提示备份
    const dirtyHint = await cdp.evaluate(`(async () => {
      const key = 'yuc_my_anime_v1';
      const map = JSON.parse(localStorage.getItem(key) || '{}');
      if (!Object.keys(map).length) {
        // 全库检索的行是只读的：加入只能走节目单
        document.querySelector('.navitem[data-tab="all"]').click();
        await new Promise((r) => setTimeout(r, 300));
        const row = document.querySelector('#grid .row');
        if (row) {
          row.querySelector('.row-link').click();
          await new Promise((r) => setTimeout(r, 300));
          document.getElementById('detailToggle').click();
          await new Promise((r) => setTimeout(r, 300));
          document.getElementById('modalClose').click();
        }
      }
      localStorage.setItem('yuc_backup_v1', String(Date.now() - 86400000));
      localStorage.setItem('yuc_dirty_v1', '5');
      document.querySelector('.navitem[data-tab="mine"]').click();
      await new Promise((r) => setTimeout(r, 350));
      const el = document.getElementById('backupHint');
      return [!el.hidden, el.textContent].join('|');
    })()`);
    check('累计改动后提示备份', /^true\|有 \d+ 处改动待备份$/.test(dirtyHint), dirtyHint);

    // 云同步弹窗：Tab 在面板内循环，Esc 关闭后焦点回到报头工具栏的「云同步」
    const syncFocus = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const trigger = document.querySelector('#toolbar [data-tool="sync"]');
      trigger.click();
      await wait(150);
      const modal = document.getElementById('syncModal');
      const opened = !modal.hidden;
      const nodes = [...modal.querySelectorAll('button, input')]
        .filter((el) => !el.disabled && el.offsetParent !== null);
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      const focusInside = document.activeElement === document.getElementById('gistToken');
      last.focus();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
      const wrapped = document.activeElement === first;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return [opened, focusInside, wrapped, modal.hidden, document.activeElement === trigger].join('|');
    })()`);
    check('云同步弹窗 Tab 循环且 Esc 后焦点归位', syncFocus === 'true|true|true|true|true', syncFocus);

    // Token 无效时应给出明确错误，而不是静默失败
    const syncErr = await cdp.evaluate(`(async () => {
      const real = window.fetch;
      window.fetch = function (url) {
        if (String(url).indexOf('api.github.com') >= 0) {
          return Promise.resolve(new Response('{}', { status: 401 }));
        }
        return real.apply(this, arguments);
      };
      document.getElementById('syncBtn').click();
      await new Promise((r) => setTimeout(r, 200));
      const opened = !document.getElementById('syncModal').hidden;
      document.getElementById('gistToken').value = 'bad-token';
      document.getElementById('gistId').value = 'gist-mock';
      document.getElementById('syncNowBtn').click();
      await new Promise((r) => setTimeout(r, 800));
      const status = document.getElementById('syncStatus').textContent;
      window.fetch = real;
      document.getElementById('syncMask').click();
      localStorage.removeItem('yuc_gist_v1');
      return [opened, status].join('|');
    })()`);
    check('云同步 Token 无效时给出提示', syncErr === 'true|Token 无效或已过期', syncErr);

    // 同步配置损坏时不能只说「未配置」：那读起来像「你从没设置过」，
    // 而实际是设置还在、只是读不出来——两者要用户做的事完全不同。
    // 同时要求原件被另存一份、且不被静默覆盖。
    await cdp.evaluate("localStorage.setItem('yuc_gist_v1', '{broken json'); localStorage.removeItem('yuc_gist_v1_broken'); true");
    await cdp.send('Page.reload');
    for (let i = 0; i < 80; i += 1) {
      try { if (await cdp.evaluate('window.__FULL_DATA_READY === true')) break; } catch {}
      await sleep(250);
    }
    const corruptSync = await cdp.evaluate(`(() => {
      document.getElementById('syncBtn').click();
      const status = document.getElementById('syncStatus').textContent;
      const raw = localStorage.getItem('yuc_gist_v1');
      const backup = localStorage.getItem('yuc_gist_v1_broken');
      document.getElementById('syncMask').click();
      localStorage.removeItem('yuc_gist_v1');
      localStorage.removeItem('yuc_gist_v1_broken');
      return [status, raw, backup].join('|');
    })()`);
    const corruptParts = corruptSync.split('|');
    check(
      '同步配置损坏时说明原因并保留原件',
      /读取失败/.test(corruptParts[0] || '') &&
        corruptParts[1] === '{broken json' && corruptParts[2] === '{broken json',
      corruptSync,
    );

    // 同步合并也不能把「弃番」改成「看完」：与加载期校正同一条越权。
    // 远端这条更新（u 更晚）、状态弃番、进度追平；合并后必须仍是弃番。
    const dropMock = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const real = window.fetch.bind(window);
        window.fetch = function (url, opts) {
          if (String(url).indexOf('api.github.com') < 0) return real.apply(this, arguments);
          const method = (opts && opts.method) || 'GET';
          const item = (window.ANIME_DATA || []).find((x) => (Number(x.e) || 0) > 0) || {};
          window.__dropId = String(item.i);
          const headers = { 'Content-Type': 'application/json' };
          if (method === 'GET') {
            return Promise.resolve(new Response(JSON.stringify({
              id: 'gist-drop',
              updated_at: 'T2',
              files: { 'yuc-anime-list.json': { content: JSON.stringify({
                app: 'yuc-anime-list', version: 3, updatedAt: new Date().toISOString(),
                items: [{ id: Number(item.i), status: 'drop', addedAt: 1, ep: Number(item.e) || 1, updatedAt: Date.now() }],
                deleted: {},
              }) } },
            }), { status: 200, headers }));
          }
          return Promise.resolve(new Response(JSON.stringify({ id: 'gist-drop', updated_at: 'T3' }), { status: 200, headers }));
        };
      })();`,
    });
    await cdp.evaluate(`(function(){
      var item = (window.ANIME_DATA || []).find(function (x) { return (Number(x.e) || 0) > 0; }) || {};
      var map = {};
      map[String(item.i)] = { s: 'drop', t: 1, ep: Number(item.e) || 1, u: 1 };
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify(map));
      localStorage.setItem('yuc_deleted_v1', '{}');
      localStorage.setItem('yuc_gist_v1', JSON.stringify({ token: 'ghp_mock', gistId: 'gist-drop', lastSync: 0 }));
      return true;
    })()`);
    await cdp.send('Page.reload');
    for (let i = 0; i < 80; i += 1) {
      try { if (await cdp.evaluate('window.__FULL_DATA_READY === true')) break; } catch {}
      await sleep(250);
    }
    let dropSync = '';
    for (let i = 0; i < 60; i += 1) {
      try {
        dropSync = await cdp.evaluate(`(() => {
          const id = window.__dropId;
          if (!id) return '';
          const map = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
          const e = map[id];
          return e ? e.s : '';
        })()`);
        if (dropSync) break;
      } catch {}
      await sleep(250);
    }
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: dropMock.result.identifier });
    await cdp.evaluate("localStorage.removeItem('yuc_gist_v1'); localStorage.removeItem('yuc_my_anime_v1'); true");
    check('同步合并不改写弃番', dropSync === 'drop', dropSync);

    // 合并也不能接受超界进度：旧客户端推上来的 9999 会被 max() 一路保留、再推回云端
    // 条目必须由用例预置、写进存储再让 mock 读：mock 若在 fetch 时自己从 ANIME_DATA 挑，
    // 启动同步（1.2s）常常早于全库补齐，挑到的是 lite 里的另一条，与本用例预置的清单
    // 对不上——看起来就是「合并没有发生」，实则是两边在说不同的条目（实测偶发 1/1）。
    const epMock = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const real = window.fetch.bind(window);
        window.fetch = function (url, opts) {
          if (String(url).indexOf('api.github.com') < 0) return real.apply(this, arguments);
          const method = (opts && opts.method) || 'GET';
          let seeded = {};
          try { seeded = JSON.parse(localStorage.getItem('__probe_ep_item') || '{}'); } catch (e) {}
          const item = { i: seeded.id, e: seeded.e };
          window.__epMergeId = String(item.i);
          window.__epMergeTotal = Number(item.e) || 0;
          const headers = { 'Content-Type': 'application/json' };
          if (method === 'GET') {
            return Promise.resolve(new Response(JSON.stringify({
              id: 'gist-ep',
              updated_at: 'T2',
              files: { 'yuc-anime-list.json': { content: JSON.stringify({
                app: 'yuc-anime-list', version: 3, updatedAt: new Date().toISOString(),
                items: [{ id: Number(item.i), status: 'doing', addedAt: 1, ep: (Number(item.e) || 1) + 9999, updatedAt: Date.now() }],
                deleted: {},
              }) } },
            }), { status: 200, headers }));
          }
          return Promise.resolve(new Response(JSON.stringify({ id: 'gist-ep', updated_at: 'T3' }), { status: 200, headers }));
        };
      })();`,
    });
    await cdp.evaluate(`(function(){
      var item = (window.ANIME_DATA || []).find(function (x) { var n = Number(x.e) || 0; return n > 1 && n < 50; }) || {};
      var map = {};
      map[String(item.i)] = { s: 'doing', t: 1, ep: 1, u: 1 };
      localStorage.setItem('__probe_ep_item', JSON.stringify({ id: String(item.i), e: Number(item.e) || 0 }));
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify(map));
      localStorage.setItem('yuc_deleted_v1', '{}');
      localStorage.setItem('yuc_gist_v1', JSON.stringify({ token: 'ghp_mock', gistId: 'gist-ep', lastSync: 0 }));
      return true;
    })()`);
    await cdp.send('Page.reload');
    for (let i = 0; i < 80; i += 1) {
      try { if (await cdp.evaluate('window.__FULL_DATA_READY === true')) break; } catch {}
      await sleep(250);
    }
    let epMerged = '';
    for (let i = 0; i < 60; i += 1) {
      try {
        epMerged = await cdp.evaluate(`(() => {
          const id = window.__epMergeId;
          if (!id) return '';
          const map = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
          const e = map[id];
          return e ? [String(e.ep), String(window.__epMergeTotal)].join('|') : '';
        })()`);
        if (epMerged) break;
      } catch {}
      await sleep(250);
    }
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: epMock.result.identifier });
    await cdp.evaluate("localStorage.removeItem('yuc_gist_v1'); localStorage.removeItem('yuc_my_anime_v1'); localStorage.removeItem('__probe_ep_item'); true");
    const epMergedParts = epMerged.split('|');
    check(
      '同步合并不接受超界进度',
      epMergedParts[0] === epMergedParts[1] && epMergedParts[1] !== '0',
      epMerged,
    );

    // 云同步：远端新增、远端状态更新、远端删除三类情况都要正确合并并回写
    const mockScript = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const real = window.fetch.bind(window);
        window.__syncCalls = [];
        window.fetch = function (url, opts) {
          if (String(url).indexOf('api.github.com') < 0) return real.apply(this, arguments);
          const method = (opts && opts.method) || 'GET';
          window.__syncCalls.push({ method, body: opts && opts.body });
          const now = Date.now();
          if (method === 'GET') {
            const ids = (window.ANIME_DATA || []).map((x) => String(x.i));
            window.__syncRemoteIds = { fresh: ids[0], updated: ids[1], removed: ids[2] };
            return Promise.resolve(new Response(JSON.stringify({
              id: 'gist-mock',
              files: { 'yuc-anime-list.json': { content: JSON.stringify({
                app: 'yuc-anime-list',
                version: 3,
                updatedAt: new Date().toISOString(),
                items: [
                  { id: Number(ids[0]), status: 'done', addedAt: 1, ep: 12, updatedAt: now },
                  { id: Number(ids[1]), status: 'drop', addedAt: 1, ep: 0, updatedAt: now },
                  { id: 990000001, status: 'want', addedAt: 1, ep: 3, updatedAt: now },
                ],
                deleted: { [ids[2]]: now },
              }) } },
            }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
          }
          return Promise.resolve(new Response(JSON.stringify({ id: 'gist-mock' }), {
            status: 200, headers: { 'Content-Type': 'application/json' },
          }));
        };
      })();`,
    });

    await cdp.evaluate(`(() => {
      const ids = (window.ANIME_DATA || []).map((x) => String(x.i));
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify({
        [ids[1]]: { s: 'want', t: 1, ep: 0, u: 1 },
        [ids[2]]: { s: 'want', t: 1, ep: 0, u: 1 },
      }));
      localStorage.setItem('yuc_deleted_v1', '{}');
      localStorage.setItem('yuc_dirty_v1', '0');
      localStorage.setItem('yuc_gist_v1', JSON.stringify({
        token: 'ghp_mock', gistId: 'gist-mock', lastSync: 0,
      }));
    })()`);
    await cdp.send('Page.reload');

    let syncMerge = '';
    for (let i = 0; i < 48; i += 1) {
      try {
        syncMerge = await cdp.evaluate(`(() => {
          const map = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
          const ids = window.__syncRemoteIds || {};
          const calls = window.__syncCalls || [];
          const patch = calls.filter((c) => c.method === 'PATCH').pop();
          let pushed = null;
          try {
            pushed = JSON.parse(JSON.parse(patch.body).files['yuc-anime-list.json'].content);
          } catch (e) {}
          return JSON.stringify({
            hasFresh: !!map[ids.fresh],
            freshStatus: map[ids.fresh] && map[ids.fresh].s,
            freshEp: map[ids.fresh] && map[ids.fresh].ep,
            updatedStatus: map[ids.updated] && map[ids.updated].s,
            hasRemoved: !!map[ids.removed],
            pushedIds: pushed ? pushed.items.map((x) => String(x.id)) : null,
            pushedUpdatedAt: pushed ? pushed.items.map((x) => Number(x.updatedAt) || 0) : null,
            pushedDeleted: pushed ? Object.keys(pushed.deleted || {}) : null,
            unknownKept: pushed ? pushed.items.some((x) => String(x.id) === '990000001') : false,
          });
        })()`);
        const state = JSON.parse(syncMerge);
        if (state.freshStatus && state.pushedIds) break;
      } catch {}
      await sleep(250);
    }
    let mergeState = {};
    try { mergeState = JSON.parse(syncMerge); } catch {}
    check(
      '云同步合并远端新增、更新与删除',
      mergeState.hasFresh === true && mergeState.freshStatus === 'done' &&
        mergeState.freshEp === 12 && mergeState.updatedStatus === 'drop' &&
        mergeState.hasRemoved === false,
      syncMerge,
    );
    check(
      '云同步把合并结果回写 Gist',
      Array.isArray(mergeState.pushedIds) && mergeState.pushedIds.length === 3 &&
        Array.isArray(mergeState.pushedDeleted) && mergeState.pushedDeleted.length === 1,
      syncMerge,
    );
    check(
      '云同步保留首屏数据之外的远端旧番',
      mergeState.unknownKept === true,
      syncMerge,
    );
    check(
      '云同步回写包含最后修改时间',
      Array.isArray(mergeState.pushedUpdatedAt) && mergeState.pushedUpdatedAt.length > 0 &&
        mergeState.pushedUpdatedAt.every((t) => t > 0),
      syncMerge,
    );

    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', {
      identifier: mockScript.result.identifier,
    });

    // 网络类失败（5xx）应自动进入退避重试队列；配置类错误（401）已在上面验证不重试
    const retryMock = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const real = window.fetch.bind(window);
        window.fetch = function (url) {
          if (String(url).indexOf('api.github.com') >= 0) {
            return Promise.resolve(new Response('{}', { status: 500 }));
          }
          return real.apply(this, arguments);
        };
      })();`,
    });
    await cdp.evaluate(
      "localStorage.setItem('yuc_gist_v1', JSON.stringify({ token: 'ghp_mock', gistId: 'gist-mock', lastSync: 0 }))",
    );
    await cdp.send('Page.reload');

    let retryStatus = '';
    for (let i = 0; i < 40; i += 1) {
      try {
        retryStatus = await cdp.evaluate("document.getElementById('syncStatus').textContent");
        if (/重试/.test(retryStatus)) break;
      } catch {}
      await sleep(300);
    }
    check('同步失败后自动排队重试', /10 秒后自动重试（1\/4）/.test(retryStatus), retryStatus);
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', {
      identifier: retryMock.result.identifier,
    });

    // 条件写入：另一台设备在 pull 与 push 之间写了新状态时，必须重新合并，而不是用旧快照覆盖
    const condMock = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const real = window.fetch.bind(window);
        window.__cond = { gets: 0, patch: null };
        window.fetch = function (url, opts) {
          if (String(url).indexOf('api.github.com') < 0) return real.apply(this, arguments);
          const method = (opts && opts.method) || 'GET';
          const item = (window.ANIME_DATA || []).find((x) => (Number(x.e) || 0) > 4) || {};
          if (method === 'GET') {
            window.__cond.gets += 1;
            // 第 1 次是同步开头的 pull；之后模拟另一台设备已写入更新的状态
            const later = window.__cond.gets > 1;
            return Promise.resolve(new Response(JSON.stringify({
              id: 'gist-cond',
              updated_at: later ? 'T2' : 'T1',
              files: { 'yuc-anime-list.json': { content: JSON.stringify({
                app: 'yuc-anime-list', version: 3, updatedAt: new Date().toISOString(),
                items: [{ id: Number(item.i), status: later ? 'drop' : 'done', addedAt: 1, ep: 1, updatedAt: Date.now() }],
                deleted: {},
              }) } },
            }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
          }
          if (method === 'PATCH') window.__cond.patch = opts.body;
          return Promise.resolve(new Response(JSON.stringify({ id: 'gist-cond', updated_at: 'T9' }), {
            status: 200, headers: { 'Content-Type': 'application/json' },
          }));
        };
      })();`,
    });
    await cdp.evaluate(
      "localStorage.setItem('yuc_my_anime_v1', '{}'); localStorage.setItem('yuc_gist_v1', JSON.stringify({ token: 'ghp_mock', gistId: 'gist-cond', lastSync: 0 }))",
    );
    await cdp.send('Page.reload');
    let condOut = '';
    for (let i = 0; i < 60; i += 1) {
      try {
        condOut = await cdp.evaluate(`(() => {
          const c = window.__cond || {};
          let pushed = null;
          try { pushed = JSON.parse(JSON.parse(c.patch).files['yuc-anime-list.json'].content); } catch (e) {}
          return JSON.stringify({ gets: c.gets || 0, status: pushed && pushed.items[0] && pushed.items[0].status });
        })()`);
        if (JSON.parse(condOut).status) break;
      } catch {}
      await sleep(250);
    }
    let condState = {};
    try { condState = JSON.parse(condOut); } catch {}
    check('云同步冲突时重新合并而非覆盖', condState.gets >= 2 && condState.status === 'drop', condOut);
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: condMock.result.identifier });

    // 墓碑比较必须取「远端与本地墓碑的较大者」：早先用 `||` 时，远端那条更旧的墓碑
    // 会短路掉本地更新的删除，导致刚删掉的条目被判定为「删除早于远端修改」而复活
    const tombState = await cdp.evaluate(`(async () => {
      const KEY = 'yuc_my_anime_v1';
      const DEL = 'yuc_deleted_v1';
      const now = Date.now();
      const id = '990000123';
      // 本地 20 秒前删除；远端带着 60 秒前（更旧）的墓碑，且条目 30 秒前被改过
      localStorage.setItem(DEL, JSON.stringify({ [id]: now - 20000 }));
      localStorage.setItem(KEY, '{}');
      return { id, localTomb: now - 20000, remoteTomb: now - 60000, remoteU: now - 30000 };
    })()`);
    const tombMock = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const mk = (payload) => ({ ok: true, status: 200, json: async () => payload,
          text: async () => JSON.stringify(payload), headers: { get: () => null } });
        const st = ${JSON.stringify(tombState)};
        const orig = window.fetch;
        window.fetch = async (url, opts) => {
          const u = String(url);
          if (u.indexOf('api.github.com') >= 0) {
            const method = (opts && opts.method) || 'GET';
            if (method === 'GET') {
              return mk({ id: 'abc', updated_at: '2020-01-01T00:00:00Z',
                files: { 'yuc-anime-list.json': { content: JSON.stringify({
                  app: 'yuc-anime-list', version: 3,
                  items: [{ id: Number(st.id), status: 'doing', addedAt: st.remoteU, ep: 3, updatedAt: st.remoteU }],
                  deleted: { [String(st.id)]: st.remoteTomb }
                }) } } });
            }
            return mk({ id: 'abc', updated_at: '2020-01-01T00:00:01Z' });
          }
          return orig(url, opts);
        };
        localStorage.setItem('yuc_gist_v1', JSON.stringify({ token: 'x', gistId: 'abc' }));
      })();`,
    });
    await cdp.send('Page.reload');
    await sleep(2200);
    const tombAfter = await cdp.evaluate(`(() => {
      let map = {}, del = {};
      try { map = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}'); } catch (e) {}
      try { del = JSON.parse(localStorage.getItem('yuc_deleted_v1') || '{}'); } catch (e) {}
      const st = ${JSON.stringify(tombState)};
      return { revived: !!map[st.id], tombKept: !!del[st.id] };
    })()`);
    check('较旧的远端墓碑不会让刚删除的条目复活', !tombAfter.revived, tombAfter);
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: tombMock.result.identifier });

    // 断开同步后，在途请求不得把 Token 写回磁盘
    // 记下 identifier：这个注入会在每次 reload 时重新执行，后面「令牌保存失败」那条
    // 断言必须能把它摘掉，否则它会一直往 yuc_gist_v1 里写探针值。
    const gistProbe = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const orig = window.fetch;
        window.fetch = (url, opts) => {
          const u = String(url);
          if (u.indexOf('api.github.com') >= 0) {
            // 故意拖慢，模拟「同步进行中断开」
            return new Promise((resolve) => setTimeout(() => resolve({
              ok: true, status: 200,
              json: async () => ({ id: 'abc', updated_at: '2020-01-01T00:00:00Z',
                files: { 'yuc-anime-list.json': { content: '{"items":[],"deleted":{}}' } } }),
              text: async () => '{"items":[],"deleted":{}}',
              headers: { get: () => null }
            }), 1500));
          }
          return orig(url, opts);
        };
        localStorage.setItem('yuc_gist_v1', JSON.stringify({ token: 'ghp_secret_probe', gistId: 'abc' }));
      })();`,
    });
    let gistProbeId = gistProbe.result.identifier;
    await cdp.send('Page.reload');
    // 必须等同步真正开始再断开：启动后 1.2s 才第一次 syncNow，
    // 若在此之前断开，loadSyncCfg 读到的是空配置、根本不会发起请求，
    // 旧代码也能"通过"，断言就成了摆设。这里留到 2s 确保请求已在途
    await sleep(2000);
    const epochOut = await cdp.evaluate(`(async () => {
      const btn = document.getElementById('syncDisconnectBtn');
      window.confirm = () => true;
      const startedAt = Date.now();
      if (btn) btn.click();
      const clearedImmediately = !localStorage.getItem('yuc_gist_v1');
      // 等足够长：mock 的 fetch 延迟 1.5s，整条链路（pull→merge→push）会连发两次，
      // 只看 3s 容易在第一次回写之前就判定通过，必须覆盖到 push 完成后的那次回写
      await new Promise((r) => setTimeout(r, 6000));
      const stillClear = !localStorage.getItem('yuc_gist_v1');
      const raw = localStorage.getItem('yuc_gist_v1') || '';
      return { clearedImmediately, stillClear, leaked: raw.indexOf('ghp_secret_probe') >= 0,
               elapsed: Date.now() - startedAt };
    })()`);
    check('断开同步后 Token 立即清除', epochOut.clearedImmediately, epochOut);
    check('断开同步后在途请求不把 Token 写回', epochOut.stillClear && !epochOut.leaked, epochOut);
    await cdp.evaluate("localStorage.removeItem('yuc_gist_v1')");

    // 另一个标签页断开：本页在途同步同样不得把 Token 写回。
    // 世代号是每个标签页各自的内存变量——A 里点「断开」只清了 A 的，B 的在途同步
    // 回来后照样 saveSyncCfg，把 A 刚删掉的令牌整份写回磁盘；A 界面说「已断开」，
    // 刷新一下又连上了。这里走真实的 storage 事件路径模拟「另一个标签页删除配置」。
    await cdp.send('Page.reload');
    await sleep(2000);   // 启动 1.2s 后才第一次 syncNow，留到 2s 确保请求已在途
    const crossTabCfg = await cdp.evaluate(`(async () => {
      const old = localStorage.getItem('yuc_gist_v1');
      localStorage.removeItem('yuc_gist_v1');
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'yuc_gist_v1', oldValue: old, newValue: null, storageArea: localStorage
      }));
      const stateEl = document.getElementById('syncState');
      const stateText = stateEl ? stateEl.textContent.trim() : '';
      const stateHidden = stateEl ? stateEl.hidden : true;
      await new Promise((r) => setTimeout(r, 6000));
      const raw = localStorage.getItem('yuc_gist_v1') || '';
      return { stateText, stateHidden, cleared: !raw, leaked: raw.indexOf('ghp_secret_probe') >= 0 };
    })()`);
    check('另一标签页断开后本页同步按钮回到「仅本机」',
      crossTabCfg.stateText === '仅本机' && crossTabCfg.stateHidden === false, crossTabCfg);
    check('另一标签页断开后本页在途同步不把 Token 写回', crossTabCfg.cleared && !crossTabCfg.leaked, crossTabCfg);

    // 同步在途时改写令牌：在途请求不得把旧配置写回磁盘。
    // 世代号原先只在「断开」时递增；改令牌/换 Gist 走的是同一条回写路径，
    // 旧配置（含旧令牌）会在在途同步完成时整份覆盖刚保存的新配置，
    // 于是新令牌从未被使用，而界面显示「已同步」。
    const cfgSwap = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        window.__probeTok = [];
        const orig = window.fetch;
        window.fetch = (url, opts) => {
          const u = String(url);
          if (u.indexOf('api.github.com') >= 0) {
            const h = (opts && opts.headers) || {};
            window.__probeTok.push(String(h.Authorization || h.authorization || '').replace('Bearer ', ''));
            // 回显请求里的 gist id：真实 Gist 的 GET 一定返回自己的 id，
            // 若固定返回一个别的 id，应用会「合法地」采纳它，断言就分不清
            // 「换配置没生效」和「采纳了服务端返回的 id」
            const gm = u.match(/\\/gists\\/([^/?#]+)/);
            const gid = gm ? gm[1] : 'created';
            // 故意拖慢：让「改写令牌」发生在拉取仍在途的时候
            return new Promise((resolve) => setTimeout(() => resolve({
              ok: true, status: 200,
              json: async () => ({ id: gid, updated_at: '2020-01-01T00:00:00Z',
                files: { 'yuc-anime-list.json': { content: '{"items":[],"deleted":{}}' } } }),
              text: async () => '{"items":[],"deleted":{}}',
              headers: { get: () => null }
            }), 1500));
          }
          return orig(url, opts);
        };
        localStorage.setItem('yuc_gist_v1', JSON.stringify({ token: 'ghp_old_tok', gistId: 'g1' }));
      })();`,
    });
    const cfgSwapId = cfgSwap.result.identifier;
    await cdp.send('Page.reload');
    // 启动后 1.2s 才发起首次同步；等到 2s 确保请求已在途
    await sleep(2000);
    const cfgSwapOut = await cdp.evaluate(`(async () => {
      document.getElementById('syncBtn').click();
      document.getElementById('gistToken').value = 'ghp_new_tok';
      document.getElementById('gistId').value = 'g2';
      document.getElementById('syncNowBtn').click();
      const savedNow = JSON.parse(localStorage.getItem('yuc_gist_v1') || '{}');
      await new Promise((r) => setTimeout(r, 7000));
      const stored = JSON.parse(localStorage.getItem('yuc_gist_v1') || '{}');
      return JSON.stringify({
        saved: savedNow.token + '/' + savedNow.gistId,
        token: stored.token, gistId: stored.gistId,
        hasEpoch: Object.prototype.hasOwnProperty.call(stored, '__epoch'),
        tokens: window.__probeTok || [],
        status: document.getElementById('syncStatus').textContent,
      });
    })()`);
    const cfgSwapParsed = JSON.parse(cfgSwapOut);
    check('同步在途时改写令牌不被旧配置写回',
      cfgSwapParsed.saved === 'ghp_new_tok/g2' &&
      cfgSwapParsed.token === 'ghp_new_tok' && cfgSwapParsed.gistId === 'g2' &&
      cfgSwapParsed.tokens.indexOf('ghp_new_tok') >= 0,
      cfgSwapOut);
    check('同步世代号不写进配置存储', cfgSwapParsed.hasEpoch === false, cfgSwapOut);
    try { await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: cfgSwapId }); } catch (e) { /* 已移除 */ }
    await cdp.evaluate("localStorage.removeItem('yuc_gist_v1')");

    // 远端同步文件读不懂时，不能按「远端为空」继续推：那会把对方的内容整份覆盖，
    // 还报「已同步」。两种读不懂（坏 JSON / 不是本应用的文件）都要停下来说清楚；
    // 空文件是例外——那确实是「没有数据」，首次写入要照常成功。
    const remoteBad = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        window.__probeNet = [];
        const mode = localStorage.getItem('__probe_remote') || 'garbage';
        const content = mode === 'garbage' ? '{broken json'
          : (mode === 'empty' ? '' : '{"items":[],"deleted":{}}');
        const orig = window.fetch;
        window.fetch = (url, opts) => {
          const u = String(url);
          if (u.indexOf('api.github.com') >= 0) {
            const method = (opts && opts.method) || 'GET';
            window.__probeNet.push(method);
            if (method === 'GET') {
              return Promise.resolve({ ok: true, status: 200,
                json: async () => ({ id: 'abc', updated_at: '2020-01-01T00:00:00Z',
                  files: { 'yuc-anime-list.json': { content } } }),
                text: async () => content, headers: { get: () => null } });
            }
            return Promise.resolve({ ok: true, status: 200,
              json: async () => ({ id: 'abc', updated_at: new Date().toISOString() }),
              text: async () => '{}', headers: { get: () => null } });
          }
          return orig(url, opts);
        };
        localStorage.setItem('yuc_gist_v1', JSON.stringify({ token: 'ghp_probe', gistId: 'abc' }));
      })();`,
    });
    const remoteBadId = remoteBad.result.identifier;
    await cdp.send('Page.reload');
    await sleep(2600);
    const remoteBadOut = await cdp.evaluate(`JSON.stringify({
      status: document.getElementById('syncStatus').textContent,
      patched: (window.__probeNet || []).filter(function (m) { return m === 'PATCH'; }).length,
      net: window.__probeNet || []
    })`);
    const badParsed = JSON.parse(remoteBadOut);
    check('远端同步文件损坏时不覆盖远端',
      /无法解析/.test(badParsed.status) && badParsed.patched === 0, remoteBadOut);

    await cdp.evaluate("localStorage.setItem('__probe_remote', 'empty')");
    await cdp.send('Page.reload');
    await sleep(2600);
    const remoteEmptyOut = await cdp.evaluate(`JSON.stringify({
      status: document.getElementById('syncStatus').textContent,
      patched: (window.__probeNet || []).filter(function (m) { return m === 'PATCH'; }).length
    })`);
    const emptyParsed = JSON.parse(remoteEmptyOut);
    check('远端同步文件为空时仍可首次写入',
      /^已同步/.test(emptyParsed.status) && emptyParsed.patched >= 1, remoteEmptyOut);
    try { await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: remoteBadId }); } catch (e) { /* 已移除 */ }
    await cdp.evaluate("localStorage.removeItem('yuc_gist_v1'); localStorage.removeItem('__probe_remote')");

    // 冷启动深链：首屏轻量数据只有最近一年，指向旧番的 d 参数应在全库补齐后打开
    await cdp.evaluate("localStorage.removeItem('yuc_gist_v1')");
    // 从构建产物里取一个确定不在首屏年份内的旧番，避免依赖页面当前加载阶段
    const coldSrc = await readFile(path.join(ROOT, 'data', 'anime-data.js'), 'utf8');
    const coldMeta = JSON.parse(coldSrc.match(/window\.ANIME_META\s*=\s*(\{[\s\S]*?\});/)[1]);
    const coldData = JSON.parse(coldSrc.slice(coldSrc.indexOf('['), coldSrc.lastIndexOf(']') + 1));
    const coldItem = coldData.find((x) => x.d && String(x.d).slice(0, 4) !== String(coldMeta.endYear));
    const coldId = coldItem ? String(coldItem.i) : '';
    // 用 replaceState 写入深链，避免当前页面的 hashchange 先触发并改写 hash
    await cdp.evaluate(`history.replaceState(null, '', location.pathname + location.search + '#d=' + ${JSON.stringify(coldId)}); true`);
    await cdp.send('Page.reload');
    let coldNote = '';
    let coldOk = false;
    for (let i = 0; i < 60; i += 1) {
      try {
        coldNote = await cdp.evaluate(`(() => {
          const d = new URLSearchParams(location.hash.slice(1)).get('d') || '';
          const href = document.getElementById('detailLink').getAttribute('href') || '';
          return [
            window.__FULL_DATA_READY === true,
            document.getElementById('program').hidden ? 'closed' : 'open',
            d,
            href.split('/').pop(),
          ].join('|');
        })()`);
        if (coldNote === 'true|open|' + coldId + '|' + coldId) { coldOk = true; break; }
      } catch {}
      await sleep(250);
    }
    check('冷启动深链在全库补齐后打开', coldOk, coldNote);

    // 无效深链（库中不存在的 id）：既不能打开，也不能让 d= 常驻地址栏。
    // 两条路径分开测：① 全库已就绪时的 hashchange；② 整页重载后由全库补齐结算。
    // ① 是缺陷现场：pendingDetail 只在「等全库」时该挂起，数据已就绪还挂起，
    //    就永远不会结算，之后每次改筛选都会把打不开的 d= 写回地址栏。
    const ghostLive = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await wait(200);
      location.hash = '#d=999999999';
      await wait(400);
      const out = {
        d: new URLSearchParams(location.hash.slice(1)).get('d') || '',
        open: !document.getElementById('program').hidden,
        toast: document.getElementById('toast').textContent.trim(),
      };
      // 再触发一次重绘，确认打不开的 d= 不会被写回地址栏
      document.querySelector('.navitem[data-tab="all"]').click();
      await wait(300);
      out.after = /(?:^|[#&])d=/.test(location.hash);
      return JSON.stringify(out);
    })()`);
    const liveOk = (() => {
      try {
        const o = JSON.parse(ghostLive);
        return o.d === '' && o.open === false && /不在库中/.test(o.toast) && o.after === false;
      } catch { return false; }
    })();

    await cdp.evaluate(`history.replaceState(null, '', location.pathname + '?ghost=1#d=999999998'); true`);
    await cdp.send('Page.reload');
    let bootOk = false;
    let ghostBoot = '';
    for (let i = 0; i < 60; i += 1) {
      try {
        ghostBoot = await cdp.evaluate(`JSON.stringify({
          ready: window.__FULL_DATA_READY === true,
          d: new URLSearchParams(location.hash.slice(1)).get('d') || '',
          open: !document.getElementById('program').hidden,
          toast: document.getElementById('toast').textContent.trim(),
        })`);
        const o = JSON.parse(ghostBoot);
        if (o.ready) {
          bootOk = o.d === '' && o.open === false && /不在库中/.test(o.toast);
          break;
        }
      } catch {}
      await sleep(250);
    }
    check('无效深链不打开、不留在地址栏', liveOk && bootOk, `live=${ghostLive} boot=${ghostBoot}`);

    // 全库数据源全部失败时的深链：既打不开，也不能静默。
    // 这是深链结算的第三种状态——数据没就绪、而且等不到了：此时无法判断 id 是否存在，
    // 所以保留 d=（重新加载成功后仍会打开），但必须说一句「暂时打不开」。
    const failBlock = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const origAppend = Node.prototype.appendChild;
        Node.prototype.appendChild = function (node) {
          // 不插入全库脚本，并立刻派发 error：三个数据源快速失败，状态稳定停在 failed，
          // 不用等 15s+15s+10s 的超时链
          if (node && node.tagName === 'SCRIPT' && /anime-data\\.js/.test(String(node.src || ''))) {
            setTimeout(function () { try { node.dispatchEvent(new Event('error')); } catch (e) {} }, 0);
            return node;
          }
          return origAppend.call(this, node);
        };
      })();`,
    });
    const failBlockId = failBlock.result.identifier;
    await cdp.evaluate(`history.replaceState(null, '', location.pathname + location.search + '#d=' + ${JSON.stringify(coldId)}); true`);
    await cdp.send('Page.reload');
    let failNote = '';
    for (let i = 0; i < 60; i += 1) {
      try {
        failNote = await cdp.evaluate(`[
          document.getElementById('dataHint').textContent || '',
          document.getElementById('toast').textContent || '',
          document.getElementById('program').hidden ? 'closed' : 'open',
        ].join('|')`);
        if (/全库加载失败/.test(failNote)) break;
      } catch {}
      await sleep(200);
    }
    check('全库数据加载失败时，深链给出说明而不是静默',
      /暂时无法打开链接里的番剧/.test(failNote), failNote);
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: failBlockId });


    // 我的番剧为空：给出明确下一步「去全部番剧」
    await cdp.evaluate("localStorage.removeItem('yuc_my_anime_v1'); history.replaceState(null, '', location.pathname + location.search); true");
    await cdp.send('Page.reload');
    await sleep(800);
    const mineEmptyCta = await cdp.evaluate(`(async () => {
      document.querySelector('.navitem[data-tab="mine"]').click();
      await new Promise((r) => setTimeout(r, 300));
      const empty = document.getElementById('empty');
      const btn = document.getElementById('browseAllBtn');
      const shown = !empty.hidden && !!btn;
      if (btn) btn.click();
      await new Promise((r) => setTimeout(r, 300));
      return [shown, document.querySelector('.navitem[data-tab="all"]').getAttribute('aria-pressed') === 'true',
        document.querySelectorAll('#grid .row').length > 0, empty.hidden].join('|');
    })()`);
    check('我的番剧为空时提供去全部番剧入口', mineEmptyCta === 'true|true|true|true', mineEmptyCta);

    // ---- 6 项低风险优化验收 ----
    // ② 纸色主题下条目里的次要文字与纸底的对比度 ≥ 4.5（明暗主题已移除，只剩这一套）
    const paperChip = await cdp.evaluate(`(() => {
      function parse(c) {
        const t = c.slice(c.indexOf('(') + 1, c.indexOf(')')).split(',').map(Number);
        return [t[0], t[1], t[2], t.length > 3 ? t[3] : 1];
      }
      function lum(c) {
        const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
        return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
      }
      function over(t, b) {
        const a = t[3];
        return [t[0] * a + b[0] * (1 - a), t[1] * a + b[1] * (1 - a), t[2] * a + b[2] * (1 - a), 1];
      }
      function ratio(a, b) {
        const x = Math.max(a, b), y = Math.min(a, b);
        return (x + 0.05) / (y + 0.05);
      }
      function bgOf(el) {
        let n = el;
        while (n && n !== document.documentElement) {
          const c = parse(getComputedStyle(n).backgroundColor);
          if (c[3] > 0) return c;
          n = n.parentElement;
        }
        return parse(getComputedStyle(document.body).backgroundColor);
      }
      function worst(sel) {
        const el = document.querySelector(sel);
        if (!el) return null;
        const fg = parse(getComputedStyle(el).color);
        const bg = bgOf(el);
        return Math.round(ratio(lum(fg), lum(bg)) * 100) / 100;
      }
      return [worst('#grid .row .row-num'), worst('#resultLabel')];
    })()`);
    check('纸色主题下次要文字对比度 ≥ 4.5', Array.isArray(paperChip) && paperChip.every((r) => r !== null && r >= 4.5), JSON.stringify(paperChip));

    // ③ 节目单有可访问名称
    const dialogLabel = await cdp.evaluate(`(() => {
      const panel = document.getElementById('program');
      const label = panel && panel.getAttribute('aria-label');
      return [!!panel, !!label, !!(label && label.length > 0)].join('|');
    })()`);
    check('节目单具备可访问名称', dialogLabel === 'true|true|true', dialogLabel);

    // ① 搜索分词预计算后，多关键词交集与排除词排序仍稳定
    const searchStable = await cdp.evaluate(`(async () => {
      const input = document.getElementById('search');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const count = async (q) => {
        input.value = q;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(400);
        return document.querySelectorAll('#grid .row').length;
      };
      // 从真实数据取一个纯中文标题，避免硬编码词在未来季度数据里消失
      const pool = (window.ANIME_DATA || []).filter(function (x) {
        return x && typeof x.t === 'string' && x.t.replace(/[^\\u4e00-\\u9fa5]/g, '').length >= 4;
      });
      const title = (pool[0] ? pool[0].t : '').replace(/[^\\u4e00-\\u9fa5]/g, '');
      const q1 = title.slice(0, 2);
      const q2 = title.slice(2, 4);
      const single = await count(q1);
      const multi = await count(q1 + ' ' + q2);
      await count('');
      return [single > 0, multi > 0, multi <= single, document.querySelectorAll('#grid .row').length > 0].join('|');
    })()`);
    check('多关键词交集非空且不多于单关键词', searchStable === 'true|true|true|true', searchStable);

    // ④ 离线提示条内置重试按钮：离线时提示联网，联网后收起并触发加载
    const offlineRetry = await cdp.evaluate(`(() => {
      const btn = document.getElementById('offlineRetry');
      const bar = document.getElementById('offlineBar');
      window.dispatchEvent(new Event('offline'));
      const shown = !bar.hidden && !!btn;
      const msgEl = document.getElementById('toast');
      msgEl.textContent = '';
      btn.click();
      const retried = /重新加载全库数据/.test(msgEl.textContent) || /仍处于离线/.test(msgEl.textContent);
      window.dispatchEvent(new Event('online'));
      const hidden = bar.hidden;
      msgEl.classList.remove('show');
      return [shown, retried, hidden].join('|');
    })()`);
    check('离线提示条可重试加载', offlineRetry === 'true|true|true', offlineRetry);

    // ⑦ 集数输入超界时给出上限提示，而非静默截断
    await cdp.evaluate(`(() => {
      const item = (window.ANIME_DATA || []).find((x) => (Number(x.e) || 0) > 3);
      if (item) localStorage.setItem('yuc_my_anime_v1', JSON.stringify({ [String(item.i)]: { status: 'doing', addedAt: Date.now(), ep: 1, updatedAt: Date.now() } }));
      history.replaceState(null, '', location.pathname);
      return true;
    })()`);
    await cdp.send('Page.reload');
    await sleep(1200);
    const epToast = await cdp.evaluate(`(async () => {
      document.querySelector('.navitem[data-tab="mine"]').click();
      await new Promise((r) => setTimeout(r, 400));
      const input = document.querySelector('#grid .row .epin');
      if (!input) return 'no-input';
      const max = Number(input.getAttribute('max')) || 0;
      if (max < 1 || max >= 9999) return 'no-cap';
      input.value = String(max + 100);
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 150));
      const msg = document.getElementById('toast').textContent;
      document.getElementById('toast').classList.remove('show');
      return msg;
    })()`);
    check('集数超界给出上限提示', /已限制为/.test(epToast), epToast);

    // ⑦之二 清空/非法输入不清零已有进度（Number('') 是 0，曾被当成"用户想看 0 话"）
    // 注意读 localStorage 而不是输入框：render() 走增量同步时输入框节点会被复用，
    // 里面仍是刚才写入的空串，只有落盘的数据才能反映真实结果
    const epKeep = await cdp.evaluate(`(async () => {
      document.querySelector('.navitem[data-tab="mine"]').click();
      await new Promise((r) => setTimeout(r, 400));
      const input = document.querySelector('#grid .row .epin');
      if (!input) return { skip: true };
      const id = input.closest('.row').dataset.id;
      const readEp = () => {
        try { return (JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}')[id] || {}).ep; } catch (e) { return 'err'; }
      };
      const before = readEp();
      input.value = '';
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 250));
      const afterClear = readEp();
      input.value = 'abc';
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 250));
      const afterJunk = readEp();
      return { before, afterClear, afterJunk, ok: before === afterClear && before === afterJunk };
    })()`);
    if (!epKeep.skip) check('清空或乱填集数不清零已有进度', epKeep.ok, `${epKeep.before} → 清空后 ${epKeep.afterClear} / 乱填后 ${epKeep.afterJunk}`);

    // ⑦之三 清单损坏时进入只读保护：必须刷新页面才能触发 loadMine，再验证不被空清单覆盖
    await cdp.evaluate(`(() => {
      localStorage.setItem('yuc_my_anime_v1', '{"1234":{"s":"done"');  // 故意截断
      return true;
    })()`);
    await cdp.send('Page.reload');
    await sleep(1500);
    const corruptGuard = await cdp.evaluate(`(async () => {
      const KEY = 'yuc_my_anime_v1';
      const before = localStorage.getItem(KEY);
      const backed = localStorage.getItem(KEY + '_broken');
      const warn = document.getElementById('storageWarn');
      const warnShown = !!(warn && !warn.hidden);
      // 切回「全部番剧」才有卡片可点（损坏时默认落在空的"我的番剧"上）
      const tabs = document.querySelectorAll('.tab');
      if (tabs[0]) tabs[0].click();
      await new Promise((r) => setTimeout(r, 500));
      const cards = document.querySelectorAll('#grid .row');
      let clicked = 0;
      for (const c of cards) {
        const t = c.querySelector('[data-act="toggle"]');
        if (t && t.textContent.indexOf('加入') >= 0) { t.click(); clicked += 1; break; }
      }
      if (!clicked && cards.length) {
        // 兜底：直接点第一张卡的 toggle，不论文案
        const t = cards[0].querySelector('[data-act="toggle"]');
        if (t) { t.click(); clicked = 1; }
      }
      await new Promise((r) => setTimeout(r, 500));
      const after = localStorage.getItem(KEY);
      return { preserved: after === before, hasBackup: !!backed && backed.length > 0, warnShown,
               clicked, cardCount: cards.length,
               afterLen: (after || '').length, beforeLen: (before || '').length };
    })()`);
    check("清单解析失败时不覆盖原始数据", corruptGuard.preserved, JSON.stringify(corruptGuard));
    check('清单解析失败时保留原始数据副本', corruptGuard.hasBackup, corruptGuard);
    check('清单解析失败时给出常驻提示', corruptGuard.warnShown, corruptGuard);
    // 收尾：清掉损坏数据，避免污染后续断言
    await cdp.evaluate(`(() => {
      localStorage.removeItem('yuc_my_anime_v1');
      localStorage.removeItem('yuc_my_anime_v1_broken');
      return true;
    })()`);
    await cdp.send('Page.reload');
    await sleep(1200);

    // 交互全程的 JS 异常复查：上面只快照了首屏，150 余项交互期间的异常此前完全漏检
    const lateErrors = cdp.events.filter(
      (e) =>
        e.method === 'Runtime.exceptionThrown' ||
        (e.method === 'Runtime.consoleAPICalled' && e.params?.type === 'error'),
    );
    check('交互过程无新增 JS 异常', lateErrors.length === jsErrors.length,
      lateErrors.length === jsErrors.length ? '' : String(lateErrors[lateErrors.length - 1].method));

    // 一级入口与筛选勾选的选中态必须暴露给读屏（不能只靠颜色）
    const pressed = await cdp.evaluate(`(() => {
      const navs = [].slice.call(document.querySelectorAll('.navitem'));
      const checks = [].slice.call(document.querySelectorAll('#filters .check'));
      const activeNav = document.querySelector('.navitem[aria-pressed="true"]');
      return [
        navs.length === 3 && navs.every((b) => b.hasAttribute('aria-pressed')),
        checks.length > 0 && checks.every((b) => b.hasAttribute('aria-pressed')),
        !!activeNav,
      ].join('|');
    })()`);
    check('一级入口与筛选勾选暴露 aria-pressed', pressed === 'true|true|true', pressed);

    // 另一个标签页写入清单：storage 事件应触发按时间戳合并，而不是各自持旧快照
    const crossTab = await cdp.evaluate(`(() => {
      const item = (window.ANIME_DATA || []).find((x) => (Number(x.e) || 0) > 4) || {};
      const target = String(item.i);
      const next = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
      // 模拟另一标签页：写入更新的状态，并派发 storage 事件（真实事件不会在同一文档触发）
      next[target] = { s: 'done', t: 1, ep: 5, u: Date.now() + 1000 };
      const raw = JSON.stringify(next);
      localStorage.setItem('yuc_my_anime_v1', raw);
      window.dispatchEvent(new StorageEvent('storage', { key: 'yuc_my_anime_v1', newValue: raw }));
      return new Promise((resolve) => setTimeout(() => {
        const m = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
        resolve([!!m[target], m[target] && m[target].s, m[target] && m[target].ep].join('|'));
      }, 400));
    })()`);
    check('其他标签页的改动按时间戳合并', crossTab === 'true|done|5', crossTab);

    // ---- 存储损坏的防护（2026-11-27 审计中修复的几处，全部需要回归保护） ----
    // 这几条走页面真实入口（localStorage + 真实函数），不在断言里另抄一份逻辑：
    // 抄一份的话测的是副本，代码改坏了副本不改，永远绿。

    // ① 清单被写成数组时必须判为损坏。typeof [] === 'object' 能骗过类型判断，
    //    随后 Object.keys 得到 "0"/"1"/"2" 全部通过 /^\d+$/，凭空多出三条收藏。
    const loadMineSrc = (await readFile(path.join(ROOT, 'index.html'), 'utf8'));
    const lmStart = loadMineSrc.indexOf('function loadMine()');
    const lmEnd = loadMineSrc.indexOf('function loadDeleted');
    const lmBody = lmStart >= 0 && lmEnd > lmStart ? loadMineSrc.slice(lmStart, lmEnd) : '';
    check('清单为数组时判为损坏（不解析成收藏）',
      /typeof parsed !== 'object' \|\| Array\.isArray\(parsed\)/.test(lmBody),
      lmBody ? (/Array\.isArray\(parsed\)/.test(lmBody) ? '已拦数组' : '未拦数组') : '未找到 loadMine');
    // 探针本身必须确保用例数 > 0，否则 0===0 会假通过
    check('清单数组防护的判据用例非空', lmBody.length > 100, `${lmBody.length} 字符`);

    // ② 墓碑损坏必须返回 null（=「不知道」），不能退化成 {}（=「没删过」）。
    //    退化的后果是另一端更旧的记录被判为新增，已删条目复活。
    const delSrc = loadMineSrc.slice(
      loadMineSrc.indexOf('function loadDeleted'),
      loadMineSrc.indexOf('function persistDeleted'),
    );
    const delNullCount = (delSrc.match(/return null;/g) || []).length;
    check('墓碑损坏返回 null 而非空对象', delNullCount >= 2 && !/catch \(e\) \{\s*return \{\};\s*\}/.test(delSrc),
      `return null ×${delNullCount}`);
    check('墓碑防护的判据用例非空', delSrc.length > 200, `${delSrc.length} 字符`);

    // ③ saveMine 必须支持 force：清单损坏时「导出备份后重新导入」是唯一恢复手段，
    //    若导入也被只读保护拦下，这句提示就是死循环。
    const saveMineSrc = loadMineSrc.slice(
      loadMineSrc.indexOf('function saveMine(opts)'),
      loadMineSrc.indexOf('function toast('),
    );
    check('saveMine 支持 force 绕过只读保护', /mineCorrupt && !\(opts && opts\.force\)/.test(saveMineSrc));
    check('force 写入成功后复位 mineCorrupt', /if \(mineCorrupt && opts && opts\.force\) \{\s*mineCorrupt = false;/.test(saveMineSrc));

    // ④ 落盘失败后，任何成功提示都必须被降级——17 个调用点里 16 个不检查返回值，
    //    只靠这里兜住，否则「已加入」会盖掉「未保存」，用户以为存好了。
    const toastSrc = loadMineSrc.slice(loadMineSrc.indexOf('function toast('),
      loadMineSrc.indexOf('function backupAt'));
    check('落盘失败后提示降级为「未保存」', /if \(saveFailedAt && Date\.now\(\) - saveFailedAt < 8000\)/.test(toastSrc));
    check('降级时清掉撤销按钮（避免对未生效的操作提供撤销）', /action = null;/.test(toastSrc));

    // ⑤ 导入必须走 normalizeEntry 并给时间戳封顶：否则 addedAt 非数字会让详情页
    //    渲染成「加入 NaN/NaN/NaN」，而未来的 updatedAt 会让该条永久赢下合并。
    // 起点必须用 change 监听器那一行，不能用 $('fileInput')——
    // importBtn 的 click 回调里也有一句 $('fileInput').click()，会先被匹配到，
    // 区间就变成了「按钮定义 → clearBtn」，把真正的导入逻辑排除在外（曾因此假 FAIL）。
    // 终点必须用 clearBtn 的 click 监听器那一行，不能用裸 $('clearBtn')——
    // render() 里的零态逻辑也会写 $('clearBtn').disabled，它排在 change 监听器之前，
    // indexOf 会先命中它，切片变成负长度空串，四条判据一起假 FAIL。
    const impSrc = loadMineSrc.slice(
      loadMineSrc.indexOf("$('fileInput').addEventListener('change'"),
      loadMineSrc.indexOf("$('clearBtn').addEventListener"),
    );
    check('导入走 normalizeEntry 归一化', /var norm = normalizeEntry\(\{/.test(impSrc));
    check('导入对时间戳封顶', /var cap = Date\.now\(\) \+ 864e5;/.test(impSrc));
    check('导入以 force 落盘', /saveMine\(\{ force: true \}\)/.test(impSrc));
    // 间距上限要放宽到 300：中间那行 try/catch 带中文注释就有 90+ 字符，
    // 原来写 120 会让判据恒假（断言永远 FAIL，看起来却像代码没写）。
    // v1.6.37 起这条的语义升级了：不再是「导入就无条件解除」，
    // 而是「确实写进磁盘、回读确认后才解除」。原来的写法只要求出现
    // `deletedCorrupt = false`，正好放过了「写不进也照样清零」的缺陷
    // ——无条件置真/置假这类问题，光看「有没有这一句」永远看不出来。
    const tombResetSrc = impSrc.slice(
      impSrc.indexOf('if (deletedCorrupt) {'),
      impSrc.indexOf('if (deletedCorrupt) {') + 700,
    );
    check('导入时墓碑损坏的解除以「真的写进去」为前提',
      /deletedCorrupt = false;/.test(tombResetSrc) &&
      /localStorage\.getItem\(DEL_KEY\) === '\{\}'/.test(tombResetSrc) &&
      /if \(delReset\) \{[\s\S]{0,80}deletedCorrupt = false;/.test(tombResetSrc),
      tombResetSrc.slice(0, 120));

    // ⑥ 转义函数必须覆盖单引号与反引号：当前属性全用双引号，但缺这两个字符
    //    意味着将来任何人写 data-x='...' 就立刻是 XSS，属于零成本回归风险。
    //    走真实渲染入口：构造一条标题含单引号的数据，看它进 DOM 后是否被实体化。
    const escEscaped = await cdp.evaluate(`(() => {
      // escapeHtml 没挂到 window，用「渲染一张卡片」这条真实路径反推：
      // 把一张现有卡片标题临时改掉不现实，改为直接验证页面是否有可用的转义出口。
      // 这里用 __searchProbe 暴露的 highlightHtml（内部调 escapeHtml）做探针。
      const P = window.__searchProbe || {};
      if (typeof P.highlightHtml === 'function') {
        const out = P.highlightHtml("a'b\\\`c<d>", '');
        return out.indexOf("'") === -1 && out.indexOf('\\\`') === -1 && out.indexOf('<') === -1;
      }
      return 'no-probe';
    })()`);
    check('渲染出口对单引号/反引号/尖括号做实体化', escEscaped === true,
      escEscaped === 'no-probe' ? '未暴露转义出口，跳过' : String(escEscaped));

    // ⑦ querySelector 拼 id 必须转义，否则含 " 或 ] 时抛 SyntaxError 中断关闭流程
    const closeSrc = loadMineSrc.slice(
      loadMineSrc.indexOf('function closeDetail()'),
      loadMineSrc.indexOf('function shiftDetail('),
    );
    check('closeDetail 用 cssEscape 包裹选择器', /listRoot\.querySelector\('\.row\[data-id="' \+ cssEscape\(id\)/.test(closeSrc));
    check('cssEscape 有原生优先 + 手写兜底', /var cssEscape = \(typeof CSS !== 'undefined'/.test(loadMineSrc));

    // ⑧ 裸插值必须清零：id / x.i / yearOf 拼进属性时都要过 escapeHtml
    const rawInterp = [];
    loadMineSrc.split('\n').forEach((line, idx) => {
      if (/data-id="' \+ id \+|"#d=' \+ id \+|data-id="' \+ x\.i \+|data-sim="' \+ x\.i \+|data-jump="' \+ yearOf/.test(line)) {
        rawInterp.push(idx + 1);
      }
    });
    check('属性插值无未转义变量', rawInterp.length === 0, rawInterp.length ? 'L' + rawInterp.join(',L') : '0 处');

    // ⑨ 多标签页合并：不能只看 mergeRemote 的返回值。
    //    返回值只表示「内存变了没」，而磁盘可能已经被对方覆盖成旧值——
    //    此时 changed=0 却不回写，对方那次改动只活在内存里，刷新就丢。
    const storageSrc = loadMineSrc.slice(loadMineSrc.indexOf("addEventListener('storage'"));
    const stBlock = storageSrc.slice(0, storageSrc.indexOf('window.__searchProbe'));
    check('storage 合并逐键比对磁盘与内存', /var diskMisaligned = false;/.test(stBlock));
    check('storage 合并在墓碑读不出时放弃', /if \(!diskDeleted\) return;/.test(stBlock));
    check('storage 合并在内存未变但磁盘不一致时仍回写',
      /if \(!changed && !diskMisaligned\) return;/.test(stBlock));
    check('syncNow 在墓碑损坏时暂停同步', /if \(deletedCorrupt\) \{/.test(loadMineSrc));

    // ⑩ Service Worker 的 fetch catch 必须返回 Response。
    //    返回 undefined 会让 respondWith 抛 TypeError，控制台报未捕获错误，
    //    请求也变成网络错误而不是干净的 504。
    const swSrc2 = await readFile(path.join(ROOT, 'sw.js'), 'utf8');
    const swLines = swSrc2.split('\n');
    const badCatch = [];
    swLines.forEach((line, i) => {
      if (!/\.catch\(function \(\) \{/.test(line)) return;
      const body = swLines.slice(i, i + 5).join('\n');
      const returnsHitOnly = /return hit;/.test(body) && !/Response/.test(body);
      if (returnsHitOnly) badCatch.push(i + 1);
    });
    check('SW 的 fetch catch 都保证返回 Response', badCatch.length === 0,
      badCatch.length ? 'L' + badCatch.join(',L') : '0 处');

    // ---- 无障碍 / 焦点 / 排序（2026-11-28 审计） ----
    // 与上一批一样：尽量走页面真实入口，不另抄逻辑。

    // ② 状态按钮的选中态必须有 aria-pressed，不能只有 .active 类。
    //    这是纯颜色表达，读屏完全感知不到当前是什么状态。
    //    同样必须先落存储再重载，否则详情里 collected=false、按钮根本不渲染。
    const statusPick = await cdp.evaluate(`(() => {
      const DATA = window.__searchProbe.data();
      const x = DATA.find((it) => it && it.i);
      if (!x) return { err: '无数据' };
      localStorage.setItem('yuc_my_anime_v1',
        JSON.stringify({ [String(x.i)]: { s: 'doing', t: Date.now(), ep: 1, u: Date.now() } }));
      localStorage.removeItem('yuc_prefs_v1');
      history.replaceState(null, '', location.pathname + '#d=' + encodeURIComponent(String(x.i)));
      return { id: String(x.i) };
    })()`).catch((e) => ({ err: e.message }));

    let statusAria = { total: 0, withAria: 0, trueOnes: [], active: [] };
    if (statusPick && !statusPick.err) {
      await cdp.send('Page.reload');
      for (let i = 0; i < 40; i += 1) {
        const got = await cdp.evaluate(`(() => {
          const btns = [].slice.call(document.querySelectorAll('#statusOpts [data-status]'));
          if (!btns.length) return null;
          return {
            total: btns.length,
            withAria: btns.filter((b) => b.hasAttribute('aria-pressed')).length,
            trueOnes: btns.filter((b) => b.getAttribute('aria-pressed') === 'true')
              .map((b) => b.getAttribute('data-status')),
            active: btns.filter((b) => b.classList.contains('active'))
              .map((b) => b.getAttribute('data-status')),
          };
        })()`).catch(() => null);
        if (got) { statusAria = got; break; }
        await sleep(250);
      }
    }
    check('状态按钮的选中态暴露 aria-pressed',
      statusAria.total > 0 && statusAria.withAria === statusAria.total,
      statusPick && statusPick.err ? statusPick.err : `${statusAria.withAria}/${statusAria.total}`);
    // 边界断言与主断言是两个独立性质：只测「有属性」不够，还要测「值正确」——
    // 一个「每个按钮都写 aria-pressed=false」的实现会让上一条全绿通关。
    check('aria-pressed 的值与视觉选中态一致',
      JSON.stringify(statusAria.trueOnes) === JSON.stringify(statusAria.active) &&
      statusAria.trueOnes.length === 1 && statusAria.trueOnes[0] === 'doing',
      `aria=${JSON.stringify(statusAria.trueOnes)} 视觉=${JSON.stringify(statusAria.active)}`);

    // ⑥ 卡片动作后焦点必须留在原处。卡片是增量同步的（模板一变整块替换），
    //    被点的按钮连同焦点一起消失，以前焦点会掉回 body：键盘用户每按一次
    //    「＋」都要从页首重新 Tab 回来，「集数 +」连按第二次根本没反应。
    //    三个场景：加入、集数 +、移出最后一条（列表清空 → 焦点交给空态）。
    const cardFocus = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const activeDesc = () => {
        const a = document.activeElement;
        if (!a || a === document.body) return 'body';
        const card = a.closest && a.closest('.row');
        return (a.dataset && a.dataset.act ? a.dataset.act : a.id || a.className) +
          (card ? '@' + card.dataset.id : '');
      };
      localStorage.removeItem('yuc_my_anime_v1');
      localStorage.removeItem('yuc_deleted_v1');
      localStorage.removeItem('yuc_prefs_v1');
      history.replaceState(null, '', location.pathname + '#tab=all&y=all&s=all&v=grid');
      return 'reset';
    })()`).catch((e) => e.message);
    await cdp.send('Page.reload');
    for (let i = 0; i < 60; i += 1) {
      if (await cdp.evaluate("window.__FULL_DATA_READY === true && document.querySelectorAll('#grid .row').length > 0").catch(() => false)) break;
      await sleep(250);
    }
    const cardFocusOut = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const activeDesc = () => {
        const a = document.activeElement;
        if (!a || a === document.body) return 'body';
        const row = a.closest && a.closest('.row');
        return (a.dataset && a.dataset.act ? a.dataset.act : a.id || a.className) +
          (row ? '@' + row.dataset.id : '');
      };
      // 全库检索的行是只读的：先从节目单加入一条，再回「我的番剧」验行内动作
      const first = document.querySelector('#grid .row');
      if (!first) return JSON.stringify({ err: 'no-row' });
      const id = first.dataset.id;
      first.querySelector('.row-link').click();
      await wait(350);
      document.getElementById('detailToggle').click();
      await wait(350);
      document.getElementById('modalClose').click();
      await wait(250);
      document.querySelector('.navitem[data-tab="mine"]').click();
      await wait(400);
      const mineRow = document.querySelector('#grid .row[data-id="' + id + '"]');
      let afterEp = 'no-row';
      if (mineRow) {
        const plus = mineRow.querySelector('[data-act="epplus"]');
        if (plus) {
          plus.focus();
          plus.click();
          await wait(300);
          afterEp = activeDesc();
        }
      }
      const nowRow = document.querySelector('#grid .row[data-id="' + id + '"]') || document.querySelector('#grid .row');
      let afterRemove = 'no-row';
      if (nowRow) {
        const t = nowRow.querySelector('[data-act="toggle"]');
        t.focus();
        t.click();
        await wait(400);
        afterRemove = activeDesc();
      }
      return JSON.stringify({ id, afterEp, afterRemove,
        left: document.querySelectorAll('#grid .row').length });
    })()`).catch((e) => JSON.stringify({ err: e.message }));
    const focusParsed = JSON.parse(cardFocusOut);
    const focusOk = focusParsed.id &&
      /^(epplus|epminus|epinput)@/.test(focusParsed.afterEp || '') &&
      (focusParsed.afterEp || '').endsWith('@' + focusParsed.id) &&
      focusParsed.left === 0 && focusParsed.afterRemove === 'empty';
    check('行内动作后焦点留在原处（集数/移出清空）', !!focusOk, cardFocusOut);

    // ⑦ 结果数必须对读屏可见（aria-live），否则输入关键词后完全静默。
    const liveRegion = await cdp.evaluate(`(() => {
      const el = document.getElementById('resultLive');
      if (!el) return { err: '无 #resultLive' };
      return {
        live: el.getAttribute('aria-live'),
        role: el.getAttribute('role'),
        hasCount: !!el.querySelector('#resultCount'),
      };
    })()`).catch((e) => ({ err: e.message }));
    check('结果数区域对读屏可见（aria-live）',
      liveRegion && liveRegion.live === 'polite' && liveRegion.role === 'status' && liveRegion.hasCount === true,
      JSON.stringify(liveRegion));


    // ---- 全库数据：串行回退 + 超时不弃数据 + 双份缓存清理 ----
    // 关键不变量是「串行」而不是「排序」：并行竞速（哪怕错开 1.2s）在真实冷启动下挡不住双下
    // —— 主源下完 2.58MB 实测需 1~4s（950/1165/2008/4163ms），1.2s 窗口只覆盖 2/5 次。
    // 串行后正常情况下第二个源根本不会被创建，误改成并发就会在这里立刻失败。
    const orderSrc = await readFile(path.join(ROOT, 'index.html'), 'utf8');
    const fnStart = orderSrc.indexOf('function raceFullSources');
    const fnEnd = orderSrc.indexOf('function loadFullData');
    const fnBody = fnStart >= 0 && fnEnd > fnStart ? orderSrc.slice(fnStart, fnEnd) : '';
    // 串行特征：只有一个创建 script 的位置（在 attempt 里），且没有 setTimeout 错峰启动
    const scriptCreateCount = (fnBody.match(/document\.createElement\('script'\)/g) || []).length;
    const hasStagger = /setTimeout\(\s*function\s*\(\)\s*\{\s*attempt|1200\s*\*\s*i/.test(fnBody);
    const serialOk =
      fnBody !== '' &&
      scriptCreateCount === 1 &&
      !hasStagger &&
      /idx\s*\+=\s*1/.test(fnBody) &&
      /indexOf|cdn\[idx\]/.test(fnBody);
    check(
      '全库数据按源顺序串行回退（不并发下载）',
      serialOk,
      `createScript=${scriptCreateCount} stagger=${hasStagger}`,
    );

    // 超时只能"提前试下一个源"，不能"丢弃已经发出的请求"。
    // 实测移除 script 节点后它不会再执行，那份已下载的字节就白费了（慢网下会白下 2.5MB，
    // 表现为就绪 28~35s、缓存里留两份完整数据）。所以超时分支必须保留 onload 并继续等。
    // 切片取不到时必须显式失败：原先 indexOf 为 -1 时 timeoutBody 是空串，
    // 两个否定条件都为 false，只剩 fnBody 非空兜底——把超时分支整段删掉也能 PASS。
    const timeoutStart = fnBody.indexOf('var timer = setTimeout');
    const timeoutEnd = timeoutStart >= 0 ? fnBody.indexOf('}, FULL_CDN_TIMEOUT)', timeoutStart) : -1;
    const timeoutBody = timeoutStart >= 0 && timeoutEnd > timeoutStart
      ? fnBody.slice(timeoutStart, timeoutEnd)
      : '';
    const clearsHandler = /onload\s*=|onerror\s*=/.test(timeoutBody);
    const removesNode = /removeChild/.test(timeoutBody);
    check(
      '全库数据源超时后仍保留已发出的请求',
      fnBody !== '' && timeoutStart >= 0 && timeoutBody !== '' && !clearsHandler && !removesNode,
      `timerFound=${timeoutStart >= 0} bodyLen=${timeoutBody.length} clearsHandler=${clearsHandler} removesNode=${removesNode}`,
    );

    // sw.js 的双份数据清理：两个 CDN 都落过盘时只留主源那份（约省 2.5MB）；
    // 但若只剩备用源那份必须保留——那是该网络环境下唯一的离线副本，删了就再也离线不了。
    //
    // 加载方式：从磁盘读出 sw.js 真实源码再注入，**不走网络**。
    // 早先用 `<script src="sw.js?dedupe=...">` 动态加载，该请求与页面自身的全库补数据、
    // CDN 竞速并发，实测连跑 3 次里偶发 1 次 `no-fn(load-error)`——属环境抖动而非页面缺陷，
    // 但会让「发布前验收全绿」这个前提不可靠。读磁盘是确定性的，且仍然是同一份源码。
    const swSrc = (await readFile(path.join(ROOT, 'sw.js'), 'utf8'));
    // 只取需要的函数：整份 sw.js 里含 self.addEventListener，注入后不影响断言，
    // 但会把页面挂上 SW 事件监听。截到 dropDuplicateData 结束即可。
    const dedupeFn = (() => {
      const start = swSrc.indexOf('var PRIMARY_DATA_HOST');
      const end = swSrc.indexOf('// 缓存写入是后台动作');
      return start >= 0 && end > start ? swSrc.slice(start, end) : '';
    })();
    const dedupe = await cdp.evaluate(`(async () => {
      // 源码通过 JSON 传参注入，避免直接把含引号/反引号的文本拼进模板字符串。
      const SRC = ${JSON.stringify(dedupeFn)};
      if (!SRC) return 'no-src';
      // 用 Function 在局部作用域求值，函数名留在闭包里，不污染页面全局。
      const dropDuplicateData = new Function(SRC + '; return dropDuplicateData;')();
      if (typeof dropDuplicateData !== 'function') return 'no-fn';
      const NAME = 'yuc-test-dedupe';
      const mk = (host) => 'https://' + host + '/gh/x/y@v1/data/anime-data.js?v=1';
      async function run(urls) {
        await caches.delete(NAME);
        const cache = await caches.open(NAME);
        for (const u of urls) await cache.put(new Request(u), new Response('x'));
        await dropDuplicateData(cache);
        const keys = await cache.keys();
        return keys.map((k) => new URL(k.url).hostname).sort().join(',');
      }
      const both = await run([mk('gcore.jsdelivr.net'), mk('cdn.jsdelivr.net')]);
      const onlyBackup = await run([mk('gcore.jsdelivr.net')]);
      const onlyPrimary = await run([mk('cdn.jsdelivr.net')]);
      await caches.delete(NAME);
      return [both, onlyBackup, onlyPrimary].join('|');
    })()`);
    check(
      '双份全库数据只保留主源副本',
      dedupe === 'cdn.jsdelivr.net|gcore.jsdelivr.net|cdn.jsdelivr.net',
      dedupe,
    );

    // ---- 撤销链路完整性（2026-11-28 第三轮审计） ----
    // 这一批断言都走页面真实入口：真的点按钮 / 真的派发长按 / 真的点 toast 上的撤销，
    // 不另抄一份「如果是我会怎么恢复」的逻辑。教训：断言里自带一份实现，
    // 缺陷态照样能 PASS（曾出现 5558/5558 全绿而实际全错）。

    // ⑧ 撤销按钮不能被后续后台提示销毁。
    //    toast 是单例容器，第一件事就是 innerHTML = ''，而撤销窗口有 5 秒——
    //    这期间云同步完成、其他标签页合并都会弹一条后台提示。
    const undoSrc = await readFile(path.join(ROOT, 'index.html'), 'utf8');
    const toastFnStart = undoSrc.indexOf('function toast(msg, action, opts)');
    const toastFnEnd = undoSrc.indexOf('function backupAt()');
    const toastFn = toastFnStart >= 0 && toastFnEnd > toastFnStart
      ? undoSrc.slice(toastFnStart, toastFnEnd) : '';
    // 排队判断必须发生在 clearTimeout 之前：若先 clearTimeout 再 return，
    // 撤销提示的 5 秒计时器已经被清掉，而按钮又没被覆盖 —— 撤销条会永久挂在屏幕上。
    const qIdx = toastFn.indexOf('toastQueue = msg;');
    const ctIdx = toastFn.indexOf('clearTimeout(toastTimer);');
    check('撤销窗口期内后台提示排队，且不销毁撤销计时器',
      toastFn !== '' && qIdx > 0 && ctIdx > qIdx,
      `queue@${qIdx} clearTimeout@${ctIdx}`);
    // 边界性质与主性质是两个独立断言：只有后台提示该排队，
    // 用户主动操作（分享/导出/检查更新）必须立即反馈，否则「点了没反应」。
    check('撤销窗口期只推迟后台提示，不推迟用户操作反馈',
      /opts\.quiet/.test(toastFn) && !/if \(!action && toastAction/.test(toastFn),
      /opts\.quiet/.test(toastFn) ? '按 quiet 标记区分' : '仍在无条件推迟');

    // 行为验证（不只是看源码）：清空 → 期间来一条普通提示 → 撤销按钮仍在且是同一个节点
    const undoLive = await cdp.evaluate(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const DATA = window.__searchProbe.data();
      const ids = [String(DATA[10].i), String(DATA[11].i)];
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify({
        [ids[0]]: { s: 'doing', t: Date.now(), ep: 3, u: Date.now() },
        [ids[1]]: { s: 'want', t: Date.now(), ep: 0, u: Date.now() }
      }));
      localStorage.removeItem('yuc_prefs_v1');
      return ids.length;
    })()`).catch((e) => e.message);
    await cdp.send('Page.reload');
    for (let i = 0; i < 60; i += 1) {
      if (await cdp.evaluate('window.__FULL_DATA_READY === true').catch(() => false)) break;
      await sleep(250);
    }
    const undoAlive = await cdp.evaluate(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      window.confirm = () => true;
      location.hash = '#tab=mine&y=all&v=grid';
      await sleep(900);
      const clearBtn = document.getElementById('clearBtn');
      if (!clearBtn) return { err: '无 #clearBtn' };
      const before = Object.keys(JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}')).length;
      clearBtn.click();
      await sleep(300);
      const btn0 = document.getElementById('toastAct');
      const afterClear = Object.keys(JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}')).length;
      if (!btn0) return { err: '清空后没有撤销按钮', before, afterClear };
      // 撤销窗口期内来一条普通提示：走 storage 事件（与真实「另一标签页合并」同一路径）
      const DATA = window.__searchProbe.data();
      const otherId = String(DATA[200].i);
      const cur = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
      cur[otherId] = { s: 'want', t: Date.now(), ep: 0, u: Date.now() };
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify(cur));
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'yuc_my_anime_v1', newValue: JSON.stringify(cur), storageArea: localStorage
      }));
      await sleep(500);
      const btn1 = document.getElementById('toastAct');
      const survived = !!btn1;
      const sameNode = btn1 === btn0;
      // 真的点下去，验证撤销有效且不抹掉期间的新增
      if (btn1) btn1.click();
      await sleep(500);
      const finalMap = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
      const finalIds = Object.keys(finalMap);
      return {
        before, afterClear, survived, sameNode,
        finalCount: finalIds.length,
        originalsBack: finalIds.length >= before,
        otherKept: finalIds.indexOf(otherId) >= 0
      };
    })()`).catch((e) => ({ err: e.message }));
    check('撤销窗口期内的普通提示不会销毁撤销按钮',
      undoAlive && undoAlive.survived === true && undoAlive.sameNode === true,
      JSON.stringify(undoAlive));
    // 反向性质：撤销不能把「清空到撤销之间」的并发新增一并抹掉。
    // 单测实测缺陷态 finalCount=1 / originalsBack=false —— 原来 2 部全丢。
    check('清空后撤销不抹掉期间的并发新增',
      undoAlive && undoAlive.afterClear === 0 &&
      undoAlive.originalsBack === true && undoAlive.otherKept === true,
      JSON.stringify(undoAlive));

    // ⑨ 撤销条必须按时收起，被排队的普通提示必须补显示（不能静默丢弃）。
    //    这条防「撤销条永不走」：计时器被清掉后按钮既不会自动隐藏、也不会被覆盖。
    const queued = await cdp.evaluate(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const DATA = window.__searchProbe.data();
      const ids = [String(DATA[30].i), String(DATA[31].i)];
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify({
        [ids[0]]: { s: 'doing', t: Date.now(), ep: 1, u: Date.now() },
        [ids[1]]: { s: 'want', t: Date.now(), ep: 0, u: Date.now() }
      }));
      return ids.length;
    })()`).catch((e) => e.message);
    await cdp.send('Page.reload');
    for (let i = 0; i < 60; i += 1) {
      if (await cdp.evaluate('window.__FULL_DATA_READY === true').catch(() => false)) break;
      await sleep(250);
    }
    const queueRes = await cdp.evaluate(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      window.confirm = () => true;
      location.hash = '#tab=mine&y=all&v=grid';
      await sleep(900);
      const clearBtn = document.getElementById('clearBtn');
      if (!clearBtn) return { err: '无 #clearBtn' };
      clearBtn.click();
      await sleep(300);
      if (!document.getElementById('toastAct')) return { err: '清空后没有撤销按钮' };
      const DATA = window.__searchProbe.data();
      const otherId = String(DATA[300].i);
      const cur = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
      cur[otherId] = { s: 'want', t: Date.now(), ep: 0, u: Date.now() };
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify(cur));
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'yuc_my_anime_v1', newValue: JSON.stringify(cur), storageArea: localStorage
      }));
      await sleep(400);
      // 等过 8 秒撤销窗口（R4-F：撤销窗 5s → 8s，与 cyber / light-novel 对齐）
      await sleep(8500);
      const el = document.getElementById('toast');
      const txt = (el.textContent || '').replace(/\\s+/g, ' ').trim();
      return {
        btnGone: !document.getElementById('toastAct'),
        txt: txt.slice(0, 40),
        // 排队提示是「已合并其他标签页的追番改动」这类普通文案，不含「撤销」
        queuedShown: txt.length > 0 && txt.indexOf('撤销') < 0
      };
    })()`).catch((e) => ({ err: e.message }));
    check('撤销条到期自动收起，且被排队的普通提示会补显示',
      queueRes && queueRes.btnGone === true && queueRes.queuedShown === true,
      JSON.stringify(queueRes));

    // 详情页（需要重置回已收藏态）
    await cdp.evaluate(`(() => {
      const DATA = window.__searchProbe.data();
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify({
        // 进度取该条目的总话数：写死 12 在总话数更少的条目上是「不可能的值」，
        // 加载期收拢（v1.6.45）之后会被改成总话数，与本用例要验的「撤销还原」无关
        [String(DATA[5].i)]: { s: 'done', t: 1700000000000, ep: Number(DATA[5].e) || 12, u: 1700000001000 }
      }));
    })()`).catch(() => {});
    await cdp.send('Page.reload');
    for (let i = 0; i < 60; i += 1) {
      if (await cdp.evaluate('window.__FULL_DATA_READY === true').catch(() => false)) break;
      await sleep(250);
    }
    const detailUndo = await cdp.evaluate(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      location.hash = '#tab=mine&y=all&v=grid';
      await sleep(900);
      const cards = [].slice.call(document.querySelectorAll('#grid .row'));
      if (!cards.length) return { err: '无卡片' };
      const id = cards[0].dataset.id;
      const link = cards[0].querySelector('.row-link');
      if (!link) return { err: '无详情链接' };
      link.click();
      await sleep(600);
      const toggle = document.getElementById('detailToggle');
      if (!toggle) return { err: '无详情按钮' };
      const beforeText = toggle.textContent;
      toggle.click();
      await sleep(400);
      const hasUndo = !!document.getElementById('toastAct');
      const textAfterRemove = toggle.textContent;
      if (hasUndo) document.getElementById('toastAct').click();
      await sleep(450);
      const back = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}')[id];
      return {
        beforeText, hasUndo, textAfterRemove,
        textAfterUndo: toggle.textContent,
        exact: !!back && back.s === 'done' &&
          back.ep === (Number((window.__searchProbe.data()[5] || {}).e) || 12) &&
          back.t === 1700000000000
      };
    })()`).catch((e) => ({ err: e.message }));
    check('详情页「移出」有撤销，撤销后按钮与记录同时回滚',
      detailUndo && detailUndo.hasUndo === true && detailUndo.exact === true &&
      detailUndo.textAfterRemove === '加入 · 我的番剧' &&
      detailUndo.textAfterUndo === '移出 · 我的番剧',
      JSON.stringify(detailUndo));

    // ⑫ 导入必须有撤销。导入的「合并」是单调加法：已有条目的进度取 max，
    //    导入一份旧备份后本地进度被推高，界面上没有任何入口能改回去。
    const importIds = await cdp.evaluate(`(() => {
      const D = window.__searchProbe.data();
      const a = String(D[5].i), b = String(D[6].i);
      // 导入的进度现在受总话数约束（与界面 setEp 同一条上限），所以这里不能写死 12：
      // 若这条番只有 12 话以下，12 会被收拢，importEp 就不再等于 12，
      // 这条断言会以「撤销没生效」的样子失败。取一个必然合法的值：
      // 总话数已知就取 min(12, 总话数)，未知（e=0）时 12 本来就被放行。
      const totalA = Number(D[5].e) || 0;
      const bump = totalA > 0 ? Math.min(12, totalA) : 12;
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify({
        [a]: { s: 'doing', t: 1700000000000, ep: Math.min(2, bump - 1) >= 0 ? Math.min(2, Math.max(0, bump - 1)) : 0, u: 1700000001000 }
      }));
      localStorage.removeItem('yuc_deleted_v1');
      localStorage.removeItem('yuc_prefs_v1');
      return JSON.stringify({ a, b, bump });
    })()`).catch((e) => e.message);
    await cdp.send('Page.reload');
    for (let i = 0; i < 60; i += 1) {
      if (await cdp.evaluate('window.__FULL_DATA_READY === true').catch(() => false)) break;
      await sleep(250);
    }
    const importRes = await cdp.evaluate(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const IDS = ${JSON.stringify(importIds)};
      if (typeof IDS !== 'string') return { err: '前置失败' };
      const { a: A, b: B, bump: BUMP } = JSON.parse(IDS);
      const before = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
      // 走真实入口：构造 File 塞进 #fileInput 再派发 change
      const backup = { items: [
        { id: A, status: 'done', ep: BUMP },   // 已有条目：进度会被推高（BUMP 已按总话数收过）
        { id: B, status: 'want', ep: 0 }       // 新条目
      ] };
      const file = new File([JSON.stringify(backup)], 'b.json', { type: 'application/json' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const input = document.getElementById('fileInput');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(750);
      const afterImport = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
      const hasUndo = !!document.getElementById('toastAct');
      const u = document.getElementById('toastAct');
      if (u) u.click();
      await sleep(650);
      const afterUndo = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
      const del = JSON.parse(localStorage.getItem('yuc_deleted_v1') || '{}');
      return {
        beforeEp: before[A] && before[A].ep,
        importEp: afterImport[A] && afterImport[A].ep,
        bump: BUMP,
        importAddedB: !!afterImport[B],
        hasUndo,
        undoEp: afterUndo[A] && afterUndo[A].ep,
        undoRemovedB: !afterUndo[B],
        tombstoneForB: !!del[B]
      };
    })()`).catch((e) => ({ err: e.message }));
    check('导入备份有撤销，且把进度回滚到导入前',
      importRes && importRes.hasUndo === true &&
      importRes.beforeEp === Math.min(2, Math.max(0, importRes.bump - 1)) &&
      importRes.importEp === importRes.bump && importRes.undoEp === importRes.beforeEp,
      JSON.stringify(importRes));
    // 撤销新增条目时必须补墓碑，否则云同步会把这条从远端又拉回来。
    // 这与上一条是两个独立性质：只测「进度回滚」的话，一个「删了但不写墓碑」的实现会全绿通关。
    check('撤销导入删除新增条目时补写墓碑',
      importRes && importRes.importAddedB === true &&
      importRes.undoRemovedB === true && importRes.tombstoneForB === true,
      JSON.stringify(importRes));

    // ⑬ 导入撤销的边界：导入之后又被改动过的条目不能一并回滚。
    //    撤销导入 ≠ 撤销导入后的一切操作。
    const dirtyRes = await cdp.evaluate(`(() => {
      const IDS = ${JSON.stringify(importIds)};
      const A = JSON.parse(IDS).a;
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify({
        [A]: { s: 'doing', t: 1700000000000, ep: 2, u: 1700000001000 }
      }));
      localStorage.removeItem('yuc_deleted_v1');
      return 1;
    })()`).catch((e) => e.message);
    await cdp.send('Page.reload');
    for (let i = 0; i < 60; i += 1) {
      if (await cdp.evaluate('window.__FULL_DATA_READY === true').catch(() => false)) break;
      await sleep(250);
    }
    const dirtyUndo = await cdp.evaluate(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const IDS = ${JSON.stringify(importIds)};
      const A = JSON.parse(IDS).a;
      const BUMP = JSON.parse(IDS).bump;
      const backup = { items: [{ id: A, status: 'done', ep: BUMP }] };
      const file = new File([JSON.stringify(backup)], 'b.json', { type: 'application/json' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const input = document.getElementById('fileInput');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(750);
      const importEp = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}')[A].ep;
      // 导入后这一条又被改过：走 storage 事件（真实的外部改动路径），
      // 不用界面上点按钮 —— 那会让撤销按钮被新提示覆盖，测不到目标分支
      const cur = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
      cur[A] = { s: 'doing', t: cur[A].t, ep: 5, u: Date.now() + 5000 };
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify(cur));
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'yuc_my_anime_v1', newValue: JSON.stringify(cur), storageArea: localStorage
      }));
      await sleep(500);
      const u = document.getElementById('toastAct');
      if (!u) return { err: '撤销按钮不在了' };
      u.click();
      await sleep(650);
      const after = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}')[A];
      return { importEp, bump: BUMP, afterEp: after && after.ep,
        toast: (document.getElementById('toast').textContent || '').slice(0, 60) };
    })()`).catch((e) => ({ err: e.message }));
    check('撤销导入不覆盖导入后被改动过的条目',
      dirtyUndo && dirtyUndo.importEp === dirtyUndo.bump && dirtyUndo.afterEp === dirtyUndo.bump &&
      /未回滚/.test(dirtyUndo.toast || ''),
      JSON.stringify(dirtyUndo));

    // ⑭ 导入没有实际改动时不给撤销按钮：一个点了什么都不会发生的按钮比没有更差。
    const noopRes = await cdp.evaluate(`(() => {
      const IDS = ${JSON.stringify(importIds)};
      const A = JSON.parse(IDS).a;
      // 种子进度也要按总话数收：若这条番只有 3 话，写 ep:9 本身就已是越界值，
      // 而「导入无改动」的前提是本地进度已 >= 备份进度，越界值会让这个前提失真。
      const BUMP = JSON.parse(IDS).bump;
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify({
        [A]: { s: 'doing', t: 1700000000000, ep: BUMP, u: 1700000001000 }
      }));
      localStorage.removeItem('yuc_deleted_v1');
      return 1;
    })()`).catch((e) => e.message);
    await cdp.send('Page.reload');
    for (let i = 0; i < 60; i += 1) {
      if (await cdp.evaluate('window.__FULL_DATA_READY === true').catch(() => false)) break;
      await sleep(250);
    }
    const noopImport = await cdp.evaluate(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const IDS = ${JSON.stringify(importIds)};
      const A = JSON.parse(IDS).a;
      // 备份进度比本地小 → 合并取 max 后没有任何变化
      // 备份进度取 0：本地已是 BUMP（>=0），合并取 max 后必然无变化
      const backup = { items: [{ id: A, status: 'doing', ep: 0 }] };
      const file = new File([JSON.stringify(backup)], 'b.json', { type: 'application/json' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const input = document.getElementById('fileInput');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(750);
      return {
        hasUndo: !!document.getElementById('toastAct'),
        bump: JSON.parse(IDS).bump,
        ep: JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}')[A].ep
      };
    })()`).catch((e) => ({ err: e.message }));
    check('导入无实际改动时不提供撤销按钮',
      noopImport && noopImport.hasUndo === false && noopImport.ep === noopImport.bump,
      JSON.stringify(noopImport));

    // ===== 第六轮：用户做了但系统没记住 =====
    // 三类「说了但做不到」：提示承诺了原件可导出却没有入口、删除标记没保存却报成功、
    // 令牌没保存却以为已连接。共同点都是**用户看不出异常**。

    // ① 清单损坏时，导出的必须是原件而不是内存里的空清单
    const CORRUPT_RAW = '{"1234":{"s":"done","ep":5},{"5678":{"s":"want"';
    await cdp.evaluate(`localStorage.setItem('yuc_my_anime_v1', ${JSON.stringify(CORRUPT_RAW)}); localStorage.removeItem('yuc_my_anime_v1_broken');`);
    await cdp.send('Page.reload');
    await sleep(2200);
    const corruptExport = await cdp.evaluate(`(async () => {
      const KEY = 'yuc_my_anime_v1';
      let captured = null, fname = null;
      const origCreate = URL.createObjectURL;
      URL.createObjectURL = function (blob) {
        const fr = new FileReader();
        fr.onload = () => { captured = String(fr.result); };
        fr.readAsText(blob);
        return origCreate.call(URL, blob);
      };
      const origClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () { fname = this.download; };
      const exp = document.getElementById('exportBtn');
      if (exp) { exp.hidden = false; exp.click(); }
      await new Promise((r) => setTimeout(r, 700));
      URL.createObjectURL = origCreate;
      HTMLAnchorElement.prototype.click = origClick;
      const txt = document.getElementById('toast').textContent || '';
      return {
        capturedLen: captured ? captured.length : 0,
        isOriginal: captured === ${JSON.stringify(CORRUPT_RAW)},
        fname: fname || '',
        toast: txt.slice(0, 80),
        brokenKept: !!localStorage.getItem(KEY + '_broken'),
      };
    })()`).catch((e) => ({ err: e.message }));
    check('清单损坏时导出的是原件而不是空清单',
      corruptExport && corruptExport.isOriginal === true && corruptExport.brokenKept === true,
      JSON.stringify(corruptExport));
    check('导出原件时文件名与提示都标明是原件',
      corruptExport && /原件/.test(corruptExport.fname) && /已导出损坏原件/.test(corruptExport.toast),
      JSON.stringify(corruptExport));

    // 恢复干净状态后再验一条：正常导出仍是 JSON（别为了修损坏路径把正常路径改坏）
    await cdp.evaluate("localStorage.removeItem('yuc_my_anime_v1'); localStorage.removeItem('yuc_my_anime_v1_broken');");
    await cdp.send('Page.reload');
    await sleep(2200);
    const normalExport = await cdp.evaluate(`(async () => {
      let captured = null, fname = null;
      const origCreate = URL.createObjectURL;
      URL.createObjectURL = function (blob) {
        const fr = new FileReader();
        fr.onload = () => { captured = String(fr.result); };
        fr.readAsText(blob);
        return origCreate.call(URL, blob);
      };
      const origClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () { fname = this.download; };
      const exp = document.getElementById('exportBtn');
      if (exp) { exp.hidden = false; exp.click(); }
      await new Promise((r) => setTimeout(r, 700));
      URL.createObjectURL = origCreate;
      HTMLAnchorElement.prototype.click = origClick;
      let p = null;
      try { p = JSON.parse(captured); } catch (e) { p = null; }
      return { fname: fname || '', isJson: !!p && Array.isArray(p.items), version: p && p.version };
    })()`).catch((e) => ({ err: e.message }));
    // 版本号从 2 升到 3：导出格式与云同步的 buildPayload 对齐（都带 deleted）。
    // 导入端仍兼容 v2（没有 deleted 就当空对象），所以老备份不会失效。
    check('清单正常时导出仍是 JSON 备份',
      normalExport && normalExport.isJson === true && normalExport.version === 3 && /\.json$/.test(normalExport.fname),
      JSON.stringify(normalExport));

    // ② 墓碑写失败时：toast 要说「删除标记未保存」，且顶部有不会被覆盖的常驻提示
    const seedIds = await cdp.evaluate(`(async () => {
      const all = document.querySelector('.navitem[data-tab="all"]');
      if (all) all.click();
      let cards = [];
      for (let i = 0; i < 30; i += 1) {
        cards = Array.from(document.querySelectorAll('#grid .row'));
        if (cards.length >= 2) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const ids = cards.slice(0, 2).map((c) => c.dataset.id);
      const m = {};
      ids.forEach((id) => { m[id] = { s: 'want', t: Date.now(), ep: 1, u: Date.now() }; });
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify(m));
      return ids;
    })()`).catch(() => []);
    await cdp.send('Page.reload');
    await sleep(2400);
    const tombFail = await cdp.evaluate(`(async () => {
      const DEL = 'yuc_deleted_v1';
      const orig = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k, v) {
        if (k === DEL) { const e = new Error('quota'); e.name = 'QuotaExceededError'; throw e; }
        return orig.call(this, k, v);
      };
      const mine = document.querySelector('.navitem[data-tab="mine"]');
      if (mine) mine.click();
      let cards = [];
      for (let i = 0; i < 30; i += 1) {
        cards = Array.from(document.querySelectorAll('#grid .row'))
          .filter((c) => { const t = c.querySelector('[data-act="toggle"]'); return t && t.textContent.indexOf('移出') >= 0; });
        if (cards.length) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!cards.length) { Storage.prototype.setItem = orig; return { __noCard: true }; }
      cards[0].querySelector('[data-act="toggle"]').click();
      await new Promise((r) => setTimeout(r, 700));
      const txt = document.getElementById('toast').textContent || '';
      const warn = document.getElementById('storageWarn');
      const out = {
        toast: txt.slice(0, 120),
        warnShown: !!(warn && !warn.hidden),
        warnText: warn ? warn.textContent.trim().slice(0, 80) : '',
        delStored: localStorage.getItem(DEL),
      };
      Storage.prototype.setItem = orig;
      return out;
    })()`).catch((e) => ({ err: e.message }));
    check('删除标记写失败时提示说明「下次同步可能拉回来」',
      tombFail && tombFail.warnShown === true && /删除记录暂时无法保存/.test(tombFail.warnText || ''),
      JSON.stringify(tombFail));
    check('删除标记写失败时 toast 同时标注未保存的只是删除标记',
      tombFail && /删除标记未保存/.test(tombFail.toast || ''),
      JSON.stringify(tombFail));

    // ③ 写入恢复后，那条删除专用横幅要撤掉（只撤自己那条，别人的警告不能顺手清）
    const tombRecover = await cdp.evaluate(`(async () => {
      const DEL = 'yuc_deleted_v1';
      const warn = document.getElementById('storageWarn');
      const beforeHidden = !!(warn && warn.hidden);
      const mine = document.querySelector('.navitem[data-tab="mine"]');
      if (mine) mine.click();
      let cards = [];
      for (let i = 0; i < 30; i += 1) {
        cards = Array.from(document.querySelectorAll('#grid .row'))
          .filter((c) => { const t = c.querySelector('[data-act="toggle"]'); return t && t.textContent.indexOf('移出') >= 0; });
        if (cards.length) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      let removed = false;
      if (cards.length) { cards[0].querySelector('[data-act="toggle"]').click(); removed = true; }
      await new Promise((r) => setTimeout(r, 800));
      return { beforeHidden, removed, afterHidden: !!(warn && warn.hidden), delNow: (localStorage.getItem(DEL) || '').slice(0, 40) };
    })()`).catch((e) => ({ err: e.message }));
    check('删除标记写入恢复后撤掉该横幅',
      tombRecover && tombRecover.beforeHidden === false && tombRecover.removed === true && tombRecover.afterHidden === true,
      JSON.stringify(tombRecover));

    // ④ 云同步令牌写失败时：状态栏与 toast 都要说清「没保存到本机」
    // 前置：这个键上可能残留别处的探针值（{"token":"ghp_secret_probe",...}）。
    // 那个探针是用 addScriptToEvaluateOnNewDocument 注入的，**每次 reload 都会再写一遍**，
    // 所以「清一次再刷新」清不掉——必须先把注入的脚本撤掉，否则后面的
    // 「stored === null」判据会恒假，看起来像被测对象有问题。
    if (gistProbeId) {
      try { await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: gistProbeId }); } catch (e) { /* 已移除 */ }
      gistProbeId = null;
    }
    await cdp.evaluate("localStorage.removeItem('yuc_gist_v1');");
    await cdp.send('Page.reload');
    await sleep(2200);
    const tokenFail = await cdp.evaluate(`(async () => {
      const GIST = 'yuc_gist_v1';
      const orig = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k, v) {
        if (k === GIST) { const e = new Error('quota'); e.name = 'QuotaExceededError'; throw e; }
        return orig.call(this, k, v);
      };
      try {
      const syncBtn = document.getElementById('syncBtn');
      if (syncBtn) syncBtn.click();
      await new Promise((r) => setTimeout(r, 400));
      document.getElementById('gistToken').value = 'ghp_TEST_TOKEN_1234567890';
      document.getElementById('gistId').value = '';
      const btn = document.getElementById('syncNowBtn');
      if (btn) btn.click();
      await new Promise((r) => setTimeout(r, 900));
      const status = document.getElementById('syncStatus');
      const out = {
        statusText: status ? status.textContent.trim().slice(0, 80) : '',
        toast: (document.getElementById('toast').textContent || '').slice(0, 80),
        stored: localStorage.getItem(GIST),
      };
      return out;
      } finally {
        Storage.prototype.setItem = orig;
      }
    })()`).catch((e) => ({ err: e.message }));
    check('令牌保存失败时不报「已连接」而明确说失败',
      tokenFail && tokenFail.stored === null &&
      /令牌保存失败/.test(tokenFail.statusText || '') &&
      /刷新后需要重新填写|刷新后需重新填写/.test(tokenFail.toast || ''),
      JSON.stringify(tokenFail));

    // ===== 第七轮：用户以为在做 A，实际做的是 B（语义漂移）=====
    // 这一轮找的不是「功能没做」，而是「文案与它旁边那个数字说的不是一回事」。
    // 共同点：代码每条路径都跑得通，但用户看到的两个数字互相矛盾，
    // 于是会以为自己的操作出了错（误删、丢数据），而实际上什么都没发生。

    // ① 「收藏 N 部」的 N 是收藏总数，不随状态筛选变
    const statSeed = await cdp.evaluate(`(async () => {
      const all = document.querySelector('.navitem[data-tab="all"]');
      if (all) all.click();
      let cards = [];
      for (let i = 0; i < 40; i += 1) {
        cards = Array.from(document.querySelectorAll('#grid .row'));
        if (cards.length >= 3) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      if (cards.length < 3) return { __seedFail: cards.length };
      const ids = cards.slice(0, 3).map((c) => c.dataset.id);
      const now = Date.now();
      const m = {};
      // 进度一律留 0：全库数据到达后会执行「已追平即自动标为看完」的校正，
      // 给 doing 条目写个 ep:3 时，若它的总话数恰好 ≤3 就会被改成 done，
      // 于是「在看」变成 0 条，断言会以「种子里没有在看条目」这种假象失败。
      m[ids[0]] = { s: 'want', t: now, ep: 0, u: now };
      m[ids[1]] = { s: 'doing', t: now, ep: 0, u: now };
      m[ids[2]] = { s: 'done', t: now, ep: 0, u: now };
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify(m));
      localStorage.removeItem('yuc_prefs_v1');
      localStorage.removeItem('yuc_deleted_v1');
      return { ids };
    })()`).catch((e) => ({ err: e.message }));
    await cdp.send('Page.reload');
    await sleep(2400);
    const statProbe = await cdp.evaluate(`(async () => {
      const read = () => ({
        stat: document.getElementById('statCount').textContent,
        badge: document.getElementById('mineCount').textContent,
        count: document.getElementById('resultCount').textContent,
        label: document.getElementById('resultLabel').textContent,
        rows: document.querySelectorAll('#grid .row').length,
      });
      const mine = document.querySelector('.navitem[data-tab="mine"]');
      if (!mine) return { __noTab: true };
      mine.click();
      await new Promise((r) => setTimeout(r, 400));
      const before = read();
      // 我的番剧已无状态筛选行；改用搜索把结果收窄，验「收藏 N 部」不跟着筛选变
      const input = document.getElementById('search');
      const titleEl = document.querySelector('#grid .row .row-title');
      if (!titleEl) return { __noRow: true, before };
      input.value = titleEl.textContent;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 450));
      const after = read();
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 300));
      return { before, after };
    })()`).catch((e) => ({ err: e.message }));
    check('「收藏 N 部」的 N 是收藏总数，不随搜索筛选变',
      statProbe && statProbe.before && statProbe.after &&
      statProbe.before.stat === '3' && statProbe.before.badge === '3' &&
      // 缺陷态下 stat 会跟着筛选变小，而同屏徽标仍是 3 —— 两个数字打架
      statProbe.after.stat === '3' && statProbe.after.badge === '3' &&
      Number(statProbe.after.count) >= 1 && Number(statProbe.after.count) < 3 &&
      statProbe.after.rows === Number(statProbe.after.count),
      JSON.stringify(statProbe));

    // ② 收藏条数不冒充「已看」：清单里同时装着想看/在看/弃番
    // 文案只陈述条数，分布交给四个分组栏头。
    check('收藏条数不写成「已看番剧」而只陈述条数',
      statProbe && statProbe.before && statProbe.after &&
      !/已看/.test(statProbe.before.label) && !/已看/.test(statProbe.after.label) &&
      statProbe.before.label === '部收藏' &&
      statProbe.after.label === '部（当前筛选）',
      JSON.stringify(statProbe && { before: statProbe.before && statProbe.before.label, after: statProbe.after && statProbe.after.label }));

    // ③ 幽灵记录（myMap 有、库中无）必须给出能解释原因的空态
    // 这是独立状态，不能落进「当前筛选下还没有番剧，换个状态看看」——
    // 那几句话在承诺一件做不到的事：用户怎么换筛选都看不到，因为数据本身不在库里。
    await cdp.evaluate(`(async () => {
      const now = Date.now();
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify({
        '999999001': { s: 'want', t: now, ep: 0, u: now },
        '999999002': { s: 'done', t: now, ep: 1, u: now },
      }));
      localStorage.removeItem('yuc_prefs_v1');
      localStorage.removeItem('yuc_deleted_v1');
    })()`);
    await cdp.send('Page.reload');
    await sleep(2400);
    const ghostState = await cdp.evaluate(`(async () => {
      const mine = document.querySelector('.navitem[data-tab="mine"]');
      if (mine) mine.click();
      await new Promise((r) => setTimeout(r, 450));
      const empty = document.getElementById('empty');
      const txt = (empty.textContent || '').replace(/\\s+/g, ' ').trim();
      return {
        hidden: !!empty.hidden,
        text: txt.slice(0, 120),
        mentionsMissing: /不在当前数据库/.test(txt),
        blamesFilter: /换个状态看看/.test(txt),
        hasExportBtn: !!document.getElementById('exportGhostBtn'),
        hasBrowseBtn: !!document.getElementById('browseAllBtn'),
        badge: document.getElementById('mineCount').textContent,
        stat: document.getElementById('statCount').textContent,
        cards: document.querySelectorAll('#grid .row').length,
      };
    })()`).catch((e) => ({ err: e.message }));
    check('幽灵记录下的空态说明「不在当前数据库」而不是让用户换筛选',
      ghostState && ghostState.hidden === false &&
      ghostState.mentionsMissing === true && ghostState.blamesFilter === false &&
      ghostState.badge === '0' && ghostState.stat === '0' && ghostState.cards === 0,
      JSON.stringify(ghostState));

    // ④ 空态里那个按钮写着「导出备份核对」，就必须真的导出
    // 只改文案不接动作，等于新造一个「说了但做不到」——正是本轮要消掉的东西。
    const ghostExport = await cdp.evaluate(`(async () => {
      let captured = null, fname = null;
      const origCreate = URL.createObjectURL;
      URL.createObjectURL = function (blob) {
        const fr = new FileReader();
        fr.onload = () => { captured = String(fr.result); };
        fr.readAsText(blob);
        return origCreate.call(URL, blob);
      };
      const origClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () { fname = this.download; };
      const btn = document.getElementById('exportGhostBtn');
      if (!btn) {
        URL.createObjectURL = origCreate;
        HTMLAnchorElement.prototype.click = origClick;
        return { __noBtn: true };
      }
      btn.click();
      await new Promise((r) => setTimeout(r, 800));
      URL.createObjectURL = origCreate;
      HTMLAnchorElement.prototype.click = origClick;
      let p = null;
      try { p = JSON.parse(captured); } catch (e) { p = null; }
      const tt = document.getElementById('toast').textContent || '';
      return {
        fname: fname || '',
        isJson: !!p && Array.isArray(p.items),
        n: p && p.items ? p.items.length : 0,
        hasExportBtn: true,
        toast: tt.slice(0, 110),
        toldWhyZero: /不在当前数据库中，未计入备份/.test(tt),
      };
    })()`).catch((e) => ({ err: e.message }));
    // 幽灵空态下导出的条数必然是 0：那几条记录压根不在库里，写进备份也不可能被导回来。
    // 所以这里验的不是「导出了几条」，而是「点了真的会导出、而且说清了为什么是 0」——
    // 一份静默的 items:[] 会让用户以为备份完整，实际什么都没存。
    check('幽灵记录空态里的「导出备份核对」按钮真的触发导出并说明为何为空',
      ghostExport && ghostExport.hasExportBtn === true && ghostExport.isJson === true &&
      ghostExport.n === 0 && ghostExport.toldWhyZero === true &&
      /\.json$/.test(ghostExport.fname || ''),
      JSON.stringify(ghostExport));

    // ===== 第八轮：往返一致性 =====
    // 前七轮都在查「界面上发生了什么」，这一轮查「导出再导入之后还是不是原来那样」。
    // 这类缺陷的特点是：当场看不出来，要等用户换设备、重装、或者几个月后恢复备份
    // 才显形——那时他已经没有原始数据可以对照了。

    // ① 导出条数必须与界面上的收藏数一致（幽灵记录不能计入备份）
    // 实测：界面「收藏 4 部」、导出提示「已导出 5 部」、导入回来「跳过 1 条无效记录」，
    // 同一次往返三个数字。用户会以为自己丢了东西，或者备份不完整。
    await cdp.evaluate(`(async () => {
      const all = document.querySelector('.navitem[data-tab="all"]');
      if (all) all.click();
      let cards = [];
      for (let i = 0; i < 40; i += 1) {
        cards = Array.from(document.querySelectorAll('#grid .row'));
        if (cards.length >= 3) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const ids = cards.slice(0, 3).map((c) => c.dataset.id);
      const now = Date.now();
      const m = {};
      m[ids[0]] = { s: 'want', t: now, ep: 0, u: now };
      m[ids[1]] = { s: 'doing', t: now, ep: 0, u: now };
      m['999999002'] = { s: 'done', t: now, ep: 1, u: now };   // 幽灵
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify(m));
      localStorage.setItem('yuc_deleted_v1', JSON.stringify({ '888888002': now }));
      localStorage.removeItem('yuc_prefs_v1');
    })()`);
    await cdp.send('Page.reload');
    await sleep(2400);
    const ghostExportCount = await cdp.evaluate(`(async () => {
      let captured = null;
      const origCreate = URL.createObjectURL;
      URL.createObjectURL = function (blob) {
        const fr = new FileReader(); fr.onload = () => { captured = String(fr.result); }; fr.readAsText(blob);
        return origCreate.call(URL, blob);
      };
      const origClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {};
      const mine = document.querySelector('.navitem[data-tab="mine"]');
      if (mine) mine.click();
      await new Promise((r) => setTimeout(r, 400));
      const stat = document.getElementById('statCount').textContent;
      const badge = document.getElementById('mineCount').textContent;
      const exp = document.getElementById('exportBtn');
      if (exp) { exp.hidden = false; exp.click(); }
      await new Promise((r) => setTimeout(r, 800));
      URL.createObjectURL = origCreate;
      HTMLAnchorElement.prototype.click = origClick;
      let p = null; try { p = JSON.parse(captured); } catch (e) {}
      const toastText = (document.getElementById('toast').textContent || '');
      return {
        stat, badge,
        exported: p && p.items ? p.items.length : -1,
        ids: p && p.items ? p.items.map((x) => String(x.id)) : [],
        toast: toastText.slice(0, 100),
        mentionsGhost: /不在当前数据库中，未计入备份/.test(toastText),
      };
    })()`).catch((e) => ({ err: e.message }));
    check('导出条数与界面收藏数一致，且说明有几条未计入',
      ghostExportCount && ghostExportCount.stat === '2' && ghostExportCount.badge === '2' &&
      ghostExportCount.exported === 2 &&
      ghostExportCount.ids.indexOf('999999002') < 0 &&
      ghostExportCount.mentionsGhost === true,
      JSON.stringify(ghostExportCount));

    // ② Markdown 导出的「共 N 部」必须等于表格实际行数
    // 标题用未过滤的 sortedMine().length，表格里 `if (!x || !e) return` 跳过了幽灵，
    // 同一个文件里两个数字对不上。
    const mdCount = await cdp.evaluate(`(async () => {
      let captured = null;
      const origCreate = URL.createObjectURL;
      URL.createObjectURL = function (blob) {
        const fr = new FileReader(); fr.onload = () => { captured = String(fr.result); }; fr.readAsText(blob);
        return origCreate.call(URL, blob);
      };
      const origClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {};
      const btn = document.getElementById('exportMd');
      if (!btn) { URL.createObjectURL = origCreate; HTMLAnchorElement.prototype.click = origClick; return { __noBtn: true }; }
      btn.click();
      await new Promise((r) => setTimeout(r, 800));
      URL.createObjectURL = origCreate;
      HTMLAnchorElement.prototype.click = origClick;
      const txt = String(captured || '');
      const head = txt.match(/共\\s*(\\d+)\\s*部/);
      // 表格行 = 以 | [ 开头的行（内容是链接），排除表头与分隔行
      const rows = txt.split('\\n').filter((l) => /^\\|\\s*\\[/.test(l)).length;
      return { declared: head ? Number(head[1]) : -1, rows };
    })()`).catch((e) => ({ err: e.message }));
    check('Markdown 导出的「共 N 部」与表格行数一致',
      mdCount && mdCount.declared === 2 && mdCount.rows === 2,
      JSON.stringify(mdCount));

    // ③ 导入的进度必须受总话数约束（与界面 setEp 同一条上限）
    // 实测：总话数 1 话的番，界面输入 9999 被截成 1 并提示「已限制为 1 话」，
    // 而导入一份 ep=9999 的备份原样写进 9999，界面显示「9999 / 1 话」。
    // 更麻烦的是导入后降不回去：导入取 max、合并也取 max。
    const epClamp = await cdp.evaluate(`(async () => {
      // 总话数得从库里取，不能从卡片 DOM 上读：.eptotal 只在「我的番剧」页渲染
      // （进度控件是那一页独有的），在「全部番剧」页 querySelector 恒为 null，
      // 断言会以 __noTotal 的形式「假跳过」——看着像前置失败，实际是取错了地方。
      // window.__searchProbe.data() 是页面自己暴露的全库视图，取 e 字段即可。
      const D = window.__searchProbe.data();
      const withTotal = D.filter((x) => Number(x.e) > 0);
      if (!withTotal.length) return { __noTotal: true };
      const pickOne = withTotal.find((x) => Number(x.e) <= 13) || withTotal[0];
      const target = String(pickOne.i), total = Number(pickOne.e);
      const payload = {
        app: 'yuc-anime-list', version: 2, exportedAt: new Date().toISOString(),
        items: [{ id: Number(target), status: 'doing', addedAt: Date.now() - 9000, ep: 9999, updatedAt: Date.now() - 9000 }],
      };
      const input = document.getElementById('fileInput');
      const file = new File([JSON.stringify(payload)], 'over.json', { type: 'application/json' });
      const dt = new DataTransfer(); dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 1200));
      const mine = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
      const tt = document.getElementById('toast').textContent || '';
      return {
        id: target, total,
        storedEp: mine[target] ? mine[target].ep : null,
        toast: tt.slice(0, 110),
        mentionsClamp: /超出总话数已按上限收拢/.test(tt),
      };
    })()`).catch((e) => ({ err: e.message }));
    check('导入的进度超出总话数时按上限收拢并说明',
      epClamp && epClamp.total > 0 && epClamp.storedEp === epClamp.total &&
      epClamp.storedEp !== 9999 && epClamp.mentionsClamp === true,
      JSON.stringify(epClamp));

    // ④ 换设备场景：备份里的墓碑必须写进本地，否则删掉的条目会被同步拉回来
    // 实测修复前：导出 hasDeleted:false；即便带上，导入端 `if (!local) return` 也会
    // 在「新设备清单为空」时跳过——而那正是需要墓碑的唯一场景。
    const tombTravel = await cdp.evaluate(`(async () => {
      const now = Date.now();
      const all = document.querySelector('.navitem[data-tab="all"]');
      if (all) all.click();
      let cards = [];
      for (let i = 0; i < 40; i += 1) {
        cards = Array.from(document.querySelectorAll('#grid .row'));
        if (cards.length >= 2) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      if (cards.length < 2) return { __noCards: cards.length };
      const ids = cards.slice(0, 2).map((c) => c.dataset.id);
      // 「原设备」：清单里有 A，墓碑里有 B（B 在原设备上被删掉了）
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify({
        [ids[0]]: { s: 'want', t: now - 3000, ep: 0, u: now - 3000 },
      }));
      localStorage.setItem('yuc_deleted_v1', JSON.stringify({ [ids[1]]: now }));
      return { ids };
    })()`).catch(() => ({}));
    await cdp.send('Page.reload');
    await sleep(2400);
    const tombExport = await cdp.evaluate(`(async () => {
      let captured = null;
      const origCreate = URL.createObjectURL;
      URL.createObjectURL = function (blob) {
        const fr = new FileReader(); fr.onload = () => { captured = String(fr.result); }; fr.readAsText(blob);
        return origCreate.call(URL, blob);
      };
      const origClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {};
      const exp = document.getElementById('exportBtn');
      if (exp) { exp.hidden = false; exp.click(); }
      await new Promise((r) => setTimeout(r, 800));
      URL.createObjectURL = origCreate;
      HTMLAnchorElement.prototype.click = origClick;
      let p = null; try { p = JSON.parse(captured); } catch (e) {}
      return { raw: String(captured || ''), hasDeleted: !!(p && p.deleted), deletedKeys: p && p.deleted ? Object.keys(p.deleted) : [] };
    })()`).catch((e) => ({ err: e.message }));
    check('导出的备份带上删除记录（墓碑）',
      tombExport && tombExport.hasDeleted === true && (tombExport.deletedKeys || []).length === 1,
      JSON.stringify({ hasDeleted: tombExport && tombExport.hasDeleted, deletedKeys: tombExport && tombExport.deletedKeys }));

    // ⑤ 换设备导入：清空之后导入那份备份，墓碑要落盘
    await cdp.evaluate("localStorage.removeItem('yuc_my_anime_v1'); localStorage.removeItem('yuc_deleted_v1');");
    await cdp.send('Page.reload');
    await sleep(2300);
    const tombArrive = await cdp.evaluate(`(async () => {
      const raw = ${JSON.stringify('__RAW__')};
      const input = document.getElementById('fileInput');
      const file = new File([raw], 'backup.json', { type: 'application/json' });
      const dt = new DataTransfer(); dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 1300));
      const mine = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
      const del = JSON.parse(localStorage.getItem('yuc_deleted_v1') || '{}');
      return {
        mineIds: Object.keys(mine), delKeys: Object.keys(del),
        toast: (document.getElementById('toast').textContent || '').slice(0, 110),
        hasUndo: !!document.getElementById('toastAct'),
      };
    })()`.replace('"__RAW__"', JSON.stringify(String(tombExport && tombExport.raw || '')))).catch((e) => ({ err: e.message }));
    check('换设备导入后删除记录落盘，删掉的条目不会复活',
      tombArrive && (tombArrive.delKeys || []).length === 1 &&
      (tombArrive.mineIds || []).length === 1 &&
      /按备份删除/.test(tombArrive.toast || ''),
      JSON.stringify(tombArrive));

    // ---- 第九轮（2026-11-28）：数据可达性 / 边界反馈 ----
    // 无首播日期的条目不能被数据层丢掉。
    //
    // 原先 adoptData() 是 `.filter(x => x.d)`，于是数据里 10438 条、界面只能拿到 10437 条，
    // 「星门」（i=449352，d 为空串）被静默丢弃：搜它的名字得 0 条、年份浏览永远见不到它，
    // 而 META.count 写着 10438。这条断言问的不是「排序对不对」，而是「它到底还在不在」。
    const noDateReach = await cdp.evaluate(`(async () => {
      const go = (sel, v, attr) => {
        const el = [...document.querySelectorAll(sel)].find((b) => b.dataset[attr] === v);
        if (el) el.click();
        return !!el;
      };
      go('#tabs .tab, [data-tab]', 'all', 'tab');
      await new Promise((r) => setTimeout(r, 200));
      const inp = document.getElementById('search');
      inp.value = '星门';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 900));
      const cards = [...document.querySelectorAll('#grid .row')];
      const hit = cards.find((c) => c.dataset.id === '449352');
      const res = {
        cards: cards.length,
        ids: cards.map((c) => c.dataset.id),
        count: (document.getElementById('resultCount') || {}).textContent,
        emptyShown: !(document.getElementById('empty') || {}).hidden,
        rendered: !!hit,
      };
      // 复位：清空搜索，避免污染后面的断言
      inp.value = '';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 500));
      return res;
    })()`).catch((e) => ({ err: e.message }));
    check('没有首播日期的条目仍能被搜到并渲染（不被数据层丢弃）',
      noDateReach && noDateReach.rendered === true &&
      (noDateReach.ids || []).indexOf('449352') >= 0 &&
      noDateReach.emptyShown === false,
      JSON.stringify(noDateReach));

    // 缺日期的条目在「按时间」里必须沉底，不能因为空串比任何日期都小而霸占首位。
    // 与上面那条是两个独立性质：它测的是「排序时怎么排」，上面测的是「还在不在」。
    // 上限只取前 240 张（首屏一页），所以不指望在这一页里看到星门，
    // 真正要守的是「首张卡片的日期必须有效」——缺陷态下首张会是没有日期的条目。
    const dateSort = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      document.querySelector('.navitem[data-tab="all"]').click();
      await wait(250);
      const sel = document.getElementById('sort');
      sel.value = 'date';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await wait(700);
      // 行内不显示首播日期（只有评分/话数/平台），排序结果要回数据里取日期比对
      const byId = new Map((window.ANIME_DATA || []).map((x) => [String(x.i), x]));
      const rows = [...document.querySelectorAll('#grid .row')];
      const ds = rows.map((r) => String((byId.get(r.dataset.id) || {}).d || ''));
      const firstDate = ds[0] || '';
      const dated = ds.filter((d) => d.length === 10 && d.charAt(4) === '-');
      let inversions = 0;
      for (let i = 1; i < dated.length; i += 1) { if (dated[i] < dated[i - 1]) inversions += 1; }
      const res = {
        firstId: rows[0] ? rows[0].dataset.id : null,
        firstDate,
        firstIsValidDate: firstDate.length === 10 && firstDate.charAt(4) === '-',
        pageRows: rows.length,
        datedCount: dated.length,
        inversions,
      };
      sel.value = 'score';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await wait(400);
      return res;
    })()`).catch((e) => ({ err: e.message }));
    check('「按时间」排序时首条日期有效，且整页日期不逆序',
      dateSort && dateSort.firstIsValidDate === true && dateSort.inversions === 0 &&
      dateSort.datedCount > 0 && dateSort.pageRows === dateSort.datedCount,
      JSON.stringify(dateSort));

    // 季度箭头到达数据边界时必须给出说明，不能静默不动。
    // 原先 shiftQuarter 边界处直接 return：最大年份的 10 月季再点「下一季度」，
    // 按钮没禁用、页面一动不动、也没有任何提示——用户只会以为按钮坏了。
    // 两个方向都要测：向上到顶、向下到底，各给一句话。
    const edgeNav = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const read = () => {
        const h = location.hash;
        return ((h.match(/[#&]y=(\\d+)/) || [])[1] || '') + '-' +
          ((h.match(/[#&]s=(\\d+)/) || [])[1] || '');
      };
      const meta = window.ANIME_META || {};
      const maxY = String(meta.endYear);
      const minY = String(meta.startYear);
      document.querySelector('.navitem[data-tab="season"]').click();
      await wait(300);

      // 向上到顶：最新季度再点「下一季」
      location.hash = '#tab=season&y=' + maxY + '&s=10';
      await wait(450);
      const upBefore = read();
      document.getElementById('nextSeason').click();
      await wait(600);
      const upAfter = read();
      const upToast = document.getElementById('toast').textContent || '';

      // 向下到底：最早季度再点「上一季」
      location.hash = '#tab=season&y=' + minY + '&s=1';
      await wait(450);
      const dnBefore = read();
      document.getElementById('prevSeason').click();
      await wait(600);
      const dnAfter = read();
      const dnToast = document.getElementById('toast').textContent || '';

      return {
        upBefore, upAfter, upStayed: upBefore === upAfter,
        upToast: upToast.slice(0, 80),
        dnBefore, dnAfter, dnStayed: dnBefore === dnAfter,
        dnToast: dnToast.slice(0, 80),
      };
    })()`).catch((e) => ({ err: e.message }));
    check('季度箭头到数据边界时说清为什么没动（上下两个方向）',
      edgeNav && edgeNav.upStayed === true && edgeNav.dnStayed === true &&
      /最新/.test(edgeNav.upToast || '') && /最早/.test(edgeNav.dnToast || ''),
      JSON.stringify(edgeNav));

    // ---- v1.6.37 失败分支：这四处 catch 从来没被执行过 ----
    // 用「给每个 catch 插探针、跑全量」统计出来的：41 个 catch 里 31 个从未命中。
    // 「从没被点过」是客观事实，读代码只会觉得每处都写了处理。

    // ⑱ 断开云同步：removeItem 失败时不能报「已断开」。
    //    原先 `try { removeItem } catch { /* 忽略 */ }` 之后无条件报成功——
    //    令牌还在磁盘上，刷新页面就自己连回来，而用户以为已经断开。
    await cdp.evaluate(`(() => {
      localStorage.setItem('yuc_gist_v1', JSON.stringify({ token: 'ghp_cut_probe', gistId: 'gg1' }));
      return true;
    })()`);
    await cdp.send('Page.reload');
    await sleep(1400);
    const cutFail = await cdp.evaluate(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const KEY = 'yuc_gist_v1';
      const origRemove = Storage.prototype.removeItem;
      Storage.prototype.removeItem = function (k) {
        if (k === KEY) { const e = new Error('readonly'); e.name = 'SecurityError'; throw e; }
        return origRemove.call(this, k);
      };
      window.confirm = () => true;
      document.getElementById('syncDisconnectBtn').click();
      await sleep(500);
      Storage.prototype.removeItem = origRemove;
      const stillOnDisk = /ghp_cut_probe/.test(localStorage.getItem(KEY) || '');
      const status = (document.getElementById('syncStatus') || {}).textContent || '';
      const toastText = (document.getElementById('toast') || {}).textContent || '';
      localStorage.removeItem(KEY);
      return {
        stillOnDisk,
        claimedDisconnected: /已断开/.test(status) || /已断开/.test(toastText),
        saidFailed: /未能断开/.test(status) || /未能断开/.test(toastText),
        status: status.slice(0, 40),
      };
    })()`).catch((e) => ({ err: e.message }));
    check('断开同步失败时不说「已断开」，且如实说明令牌未清除',
      cutFail && cutFail.stillOnDisk === true && cutFail.claimedDisconnected === false &&
      cutFail.saidFailed === true, JSON.stringify(cutFail));

    // ⑲ 清单写入成功后要撤掉自己那条失败横幅。
    //    「失败时亮起」与「成功时熄灭」必须成对，否则用户腾出空间重试成功后，
    //    横幅还挂着「改动暂不保存」，他无法判断救回来没有。
    await cdp.evaluate("localStorage.removeItem('yuc_my_anime_v1'); true");
    await cdp.send('Page.reload');
    await sleep(1400);
    const warnPair = await cdp.evaluate(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const KEY = 'yuc_my_anime_v1';
      const warn = document.getElementById('storageWarn');
      document.querySelector('.navitem[data-tab="all"]').click();
      await sleep(600);
      // 全库检索的行是只读的：加入一律走节目单
      const addViaPanel = async (i) => {
        const row = document.querySelectorAll('#grid .row')[i];
        if (!row) return false;
        row.querySelector('.row-link').click();
        await sleep(350);
        document.getElementById('detailToggle').click();
        await sleep(400);
        document.getElementById('modalClose').click();
        await sleep(250);
        return true;
      };
      if (!(await addViaPanel(0))) return { err: 'no-row' };
      // 阶段 A：写失败
      const origSet = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k, v) {
        if (k === KEY) { const e = new Error('quota'); e.name = 'QuotaExceededError'; throw e; }
        return origSet.call(this, k, v);
      };
      try {
        await addViaPanel(1);
        await sleep(400);
      } finally {
        // 阶段 B：存储恢复
        Storage.prototype.setItem = origSet;
      }
      const fail = { hidden: warn.hidden, text: warn.textContent.slice(0, 18) };
      await addViaPanel(2);
      await sleep(600);
      const ok = {
        hidden: warn.hidden,
        text: warn.textContent.slice(0, 18),
        saved: (localStorage.getItem(KEY) || '').length > 2,
      };
      localStorage.removeItem(KEY);
      return { fail, ok };
    })()`).catch((e) => ({ err: e.message }));
    check('清单写入失败后成功时，失败横幅能收起（失败/恢复成对）',
      warnPair && warnPair.fail && warnPair.fail.hidden === false &&
      warnPair.ok && warnPair.ok.saved === true && warnPair.ok.hidden === true,
      JSON.stringify(warnPair));
    // 反向：[存储被禁用] 那条不该被 saveMine 的成功路径顺手清掉
    const warnOwnerKeep = await cdp.evaluate(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const warn = document.getElementById('storageWarn');
      // 手动模拟「存储被禁用」这条横幅在场（owner=disabled）
      warn.hidden = false;
      warn.textContent = '当前浏览器禁用了本地存储，加入的番剧只在本次打开期间有效。';
      // 走一次正常的 saveMine 成功路径（此时存储其实可用）
      document.querySelector('.navitem[data-tab="all"]').click();
      await sleep(500);
      const row = document.querySelector('#grid .row');
      if (!row) return { err: 'no-row' };
      row.querySelector('.row-link').click();
      await sleep(350);
      document.getElementById('detailToggle').click();
      await sleep(500);
      document.getElementById('modalClose').click();
      await sleep(250);
      const stillShown = !warn.hidden;
      localStorage.removeItem('yuc_my_anime_v1');
      return { stillShown, clicked: true, text: warn.textContent.slice(0, 16) };
    })()`).catch((e) => ({ err: e.message }));
    check('别人的警告不会被写入成功顺手清掉（只撤自己那条）',
      warnOwnerKeep && warnOwnerKeep.clicked === true && warnOwnerKeep.stillShown === true,
      JSON.stringify(warnOwnerKeep));

    // ⑳ 墓碑写不进时不能解封同步：注释写「写不进就保持暂停」，代码却无条件清零。
    //    磁盘上 DEL_KEY 还是损坏内容、内存里却认定墓碑可用，下次同步推空墓碑上去，
    //    等于向所有设备广播「我没删过任何东西」。
    await cdp.evaluate(`(() => {
      localStorage.setItem('yuc_deleted_v1', '{broken');
      localStorage.setItem('yuc_my_anime_v1', '{}');
      localStorage.setItem('yuc_gist_v1', JSON.stringify({ token: 'ghp_tomb_probe', gistId: 'g9' }));
      return true;
    })()`);
    await cdp.send('Page.reload');
    await sleep(2200);
    const tombUnssealed = await cdp.evaluate(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const DEL = 'yuc_deleted_v1';
      const pausedBefore = /删除记录损坏/.test((document.getElementById('syncStatus') || {}).textContent || '');
      const origSet = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k, v) {
        if (k === DEL) { const e = new Error('quota'); e.name = 'QuotaExceededError'; throw e; }
        return origSet.call(this, k, v);
      };
      try {
      const anyId = (window.ANIME_DATA || [])[0] && (window.ANIME_DATA || [])[0].i;
      const payload = { app: 'yuc-anime-list', version: 3,
        items: [{ id: Number(anyId), status: 'done', ep: 1 }], deleted: {} };
      const input = document.getElementById('fileInput');
      const dt = new DataTransfer();
      dt.items.add(new File([JSON.stringify(payload)], 'b.json', { type: 'application/json' }));
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(1500);
      } finally {
        Storage.prototype.setItem = origSet;
      }
      // 导入后手动点一次同步：仍被拦着 → 状态栏还是「删除记录损坏」
      const syncBtn = document.getElementById('syncBtn');
      if (syncBtn) syncBtn.click();
      await sleep(400);
      const tok = document.getElementById('gistToken');
      const gid = document.getElementById('gistId');
      if (tok) tok.value = 'ghp_tomb_probe';
      if (gid) gid.value = 'g9';
      const nowBtn = document.getElementById('syncNowBtn');
      if (nowBtn) nowBtn.click();
      await sleep(1200);
      const statusAfter = (document.getElementById('syncStatus') || {}).textContent || '';
      const delOnDisk = String(localStorage.getItem(DEL) || '').slice(0, 10);
      localStorage.removeItem(DEL);
      localStorage.removeItem('yuc_gist_v1');
      localStorage.removeItem('yuc_my_anime_v1');
      return {
        pausedBefore, delOnDisk,
        stillPaused: /删除记录损坏/.test(statusAfter),
        statusAfter: statusAfter.slice(0, 34),
      };
    })()`).catch((e) => ({ err: e.message }));
    check('墓碑写不进时同步仍保持暂停（不推空墓碑）',
      tombUnssealed && tombUnssealed.pausedBefore === true &&
      tombUnssealed.delOnDisk === '{broken' && tombUnssealed.stillPaused === true,
      JSON.stringify(tombUnssealed));

    // 加载期的「进度追平→看完」校正不能越权：不碰用户显式标记的「弃番」，
    // 也不把 u（最后更新时间）刷成加载时刻——加载不是用户改动
    await cdp.evaluate(`(function(){
      var d = (window.ANIME_DATA || []).filter(function (x) { return (Number(x.e) || 0) > 0; }).slice(0, 3);
      var map = {};
      d.forEach(function (x, i) {
        map[String(x.i)] = { s: ['doing', 'drop', 'want'][i], t: 1000 + i * 1000, ep: Number(x.e), u: 1000 + i * 1000 };
      });
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify(map));
      localStorage.setItem('yuc_deleted_v1', '{}');
      localStorage.setItem('yuc_dirty_v1', '0');
      return true;
    })()`);
    await cdp.send('Page.reload');
    for (let i = 0; i < 80; i += 1) {
      try { if (await cdp.evaluate('window.__FULL_DATA_READY === true')) break; } catch {}
      await sleep(250);
    }
    await sleep(600);
    const epFix = await cdp.evaluate(`(() => {
      const map = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
      const rows = Object.keys(map).sort((a, b) => map[a].u - map[b].u).map((id) => {
        const e = map[id];
        return [e.s, e.u].join(':');
      });
      return rows.join('|');
    })()`);
    check(
      '重新加载不改写弃番与最后更新时间',
      epFix === 'done:1000|drop:2000|done:3000',
      epFix,
    );

    // 超界进度（旧版本推上来的 9999）在加载时要收拢到总话数，否则卡片显示「9999 / 12 话」
    // 且「＋」永远禁用；收拢属于修复不可能的值，同样不该改 u
    await cdp.evaluate(`(function(){
      var item = (window.ANIME_DATA || []).find(function (x) { var n = Number(x.e) || 0; return n > 1 && n < 50; }) || {};
      var map = {};
      map[String(item.i)] = { s: 'doing', t: 1, ep: (Number(item.e) || 1) + 9999, u: 1000 };
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify(map));
      localStorage.setItem('yuc_deleted_v1', '{}');
      localStorage.setItem('yuc_dirty_v1', '0');
      return true;
    })()`);
    await cdp.send('Page.reload');
    for (let i = 0; i < 80; i += 1) {
      try { if (await cdp.evaluate('window.__FULL_DATA_READY === true')) break; } catch {}
      await sleep(250);
    }
    await sleep(600);
    const epLoadClamp = await cdp.evaluate(`(() => {
      const map = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
      const id = Object.keys(map)[0];
      const e = map[id] || {};
      const item = (window.ANIME_DATA || []).find((x) => String(x.i) === id) || {};
      return [String(e.ep), String(Number(item.e) || 0), String(e.u), String(e.s)].join('|');
    })()`);
    const epParts = epLoadClamp.split('|');
    check(
      '加载时把超界进度收拢到总话数',
      epParts[0] === epParts[1] && epParts[1] !== '0' && epParts[2] === '1000' && epParts[3] === 'done',
      epLoadClamp,
    );

    // 批量选择期间把某条移出，再点「批量标记」：不能把它重新建出来。
    // 否则同一条既在清单里又在墓碑里，下一次同步会按墓碑删掉，
    // 用户看到的是「刚标记完，它自己消失了」。
    await cdp.evaluate(`(function(){
      var d = (window.ANIME_DATA || []).slice(0, 2);
      var map = {};
      d.forEach(function (x) { map[String(x.i)] = { s: 'doing', t: 1700000000000, ep: 1, u: 1700000001000 }; });
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify(map));
      localStorage.setItem('yuc_deleted_v1', '{}');
      localStorage.setItem('yuc_dirty_v1', '0');
      return true;
    })()`);
    await cdp.send('Page.reload');
    for (let i = 0; i < 80; i += 1) {
      try { if (await cdp.evaluate('window.__FULL_DATA_READY === true')) break; } catch {}
      await sleep(250);
    }
    const bulkTomb = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      document.querySelector('.navitem[data-tab="mine"]').click();
      await wait(300);
      document.getElementById('bulkBtn').click();
      await wait(300);
      // 每次勾选都会整块重绘，节点会被换掉：必须逐个重新查询再点，
      // 一次性遍历旧 NodeList 时后面的按钮已经不在文档里
      const boxCount = document.querySelectorAll('#grid .row .selbox').length;
      for (let i = 0; i < boxCount; i += 1) {
        const b = document.querySelectorAll('#grid .row .selbox')[i];
        if (b) b.click();
        await wait(200);
      }
      await wait(300);
      const selected = document.querySelectorAll('#grid .row.selected').length;
      const card = document.querySelector('#grid .row');
      const id = card.dataset.id;
      const tog = card.querySelector('[data-act="toggle"]');
      if (!tog) return JSON.stringify({ err: 'no-toggle' });
      tog.click();
      await wait(400);
      const bulk = document.querySelector('[data-bulk="doing"]');
      if (!bulk) return JSON.stringify({ err: 'no-bulk' });
      bulk.click();
      await wait(500);
      const map = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
      const del = JSON.parse(localStorage.getItem('yuc_deleted_v1') || '{}');
      const overlap = Object.keys(map).filter((k) => del[k]);
      return JSON.stringify({
        selected,
        removedAbsent: !map[id] && !!del[id],
        overlap: overlap.length,
      });
    })()`);
    let bulkState = {};
    try { bulkState = JSON.parse(bulkTomb); } catch {}
    check(
      '批量标记不会复活已移出的条目',
      bulkState.selected === 2 && bulkState.removedAbsent === true && bulkState.overlap === 0,
      bulkTomb,
    );

    // 「上次备份 12/30」跨年必须带年份：提示存在的意义就是让用户判断该不该再导出，
    // 只写月日时两年前的备份会被读成上周
    await cdp.evaluate(`(function(){
      var item = (window.ANIME_DATA || [])[0] || {};
      var map = {};
      map[String(item.i)] = { s: 'want', t: 1700000000000, ep: 0, u: 1700000000000 };
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify(map));
      localStorage.setItem('yuc_deleted_v1', '{}');
      localStorage.setItem('yuc_dirty_v1', '0');
      localStorage.setItem('yuc_backup_v1', String(new Date(2024, 11, 30, 10, 0, 0).getTime()));
      return true;
    })()`);
    await cdp.send('Page.reload');
    for (let i = 0; i < 80; i += 1) {
      try { if (await cdp.evaluate('window.__FULL_DATA_READY === true')) break; } catch {}
      await sleep(250);
    }
    const backupHint = await cdp.evaluate(`(() => {
      const el = document.getElementById('backupHint');
      return [el.hidden ? 'hidden' : 'shown', el.textContent.trim()].join('|');
    })()`);
    check('跨年备份提示带年份', backupHint === 'shown|上次备份 2024/12/30', backupHint);

    // 「≥5 处 → 提示待备份」那半段前文已覆盖（累计改动后提示备份）；这里补**归零**那半段：
    // 导出后 `markBackup` 必须清掉计数，提示回到「上次备份…」——否则用户按提示导出了，
    // 提示还挂着「有 N 处改动待备份」，看起来像导出没生效，下一步多半是再导一次。
    const dirtyReset = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const bump = async () => {
        document.querySelector('.navitem[data-tab="all"]').click();
        await wait(120);
      };
      const el = () => document.getElementById('backupHint');
      localStorage.setItem('yuc_backup_v1', String(Date.now() - 3600e3));
      localStorage.setItem('yuc_dirty_v1', '5');
      await bump();
      const atFive = el().textContent.trim();
      document.getElementById('exportBtn').click();
      await wait(300);
      const afterExport = el().textContent.trim();
      const dirtyAfter = localStorage.getItem('yuc_dirty_v1');
      localStorage.setItem('yuc_dirty_v1', '3');
      await bump();
      const atThree = el().textContent.trim();
      return JSON.stringify({ atFive, afterExport, dirtyAfter, atThree });
    })()`).catch((e) => JSON.stringify({ err: e.message }));
    let dirtyResetRes = {};
    try { dirtyResetRes = JSON.parse(dirtyReset); } catch {}
    check(
      '导出备份后改动计数归零，提示回到「上次备份」',
      dirtyResetRes.atFive === '有 5 处改动待备份' &&
      dirtyResetRes.dirtyAfter === null &&
      /^上次备份 /.test(dirtyResetRes.afterExport || '') &&
      /^上次备份 /.test(dirtyResetRes.atThree || ''),
      dirtyReset,
    );

    // 全库未就绪（首屏 lite 窗口，或全库数据源全部不可达）时，备份的导出与导入都不能丢条目。
    // byId 这时只有最近一年，若把它当成「库的全部」，清单里的旧番会被整批当成幽灵：
    // 导出缺条目、导入被报成「无效记录」。两种加载状态必须给出同一份内容——
    // 清单是用户的数据，目录只是展示层。
    //
    // 制造「全库一直不到」不能靠断网或挡 URL：SW 缓存/磁盘缓存命中时它照样会就绪
    // （实测有一次导出时未就绪、1 秒后却就绪，断言时红时绿）。这里在页面脚本执行前
    // 替换 appendChild：凡是要插入 data/anime-data.js 的 <script> 一律不插，
    // 加载器自己的超时与回退照常跑，状态稳定停在「未就绪」，与网络环境无关。
    const liteBlock = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const origAppend = Node.prototype.appendChild;
        Node.prototype.appendChild = function (node) {
          if (node && node.tagName === 'SCRIPT' && /anime-data\\.js/.test(String(node.src || ''))) return node;
          return origAppend.call(this, node);
        };
        // 新文档标记：旧文档在被销毁前也报告有卡片，只轮询卡片数会读到上一页的结果
        window.__LITE_PROBE_DOC = 1;
      })();`,
    });
    const liteBlockId = liteBlock.result.identifier;
    const liteSeed = await cdp.evaluate(`(async () => {
      const src = await (await fetch('data/anime-lite.js')).text();
      const lite = JSON.parse(src.slice(src.indexOf('['), src.lastIndexOf(']') + 1));
      const liteIds = new Set(lite.map((x) => String(x.i)));
      const olds = (window.ANIME_DATA || []).filter((x) => !liteIds.has(String(x.i)));
      if (!lite.length || olds.length < 4) return JSON.stringify({ err: 'no-sample' });
      const now = Date.now();
      const map = {};
      const one = String(lite[0].i);
      const a = String(olds[0].i);
      const b = String(olds[1].i);
      const c = String(olds[2].i);
      const d = String(olds[3].i);
      map[one] = { s: 'doing', t: now - 3000, ep: 1, u: now - 3000 };
      map[a] = { s: 'done', t: now - 6000, ep: 2, u: now - 6000 };
      map[b] = { s: 'want', t: now - 9000, ep: 0, u: now - 9000 };
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify(map));
      localStorage.removeItem('yuc_deleted_v1');
      return JSON.stringify({ one, a, b, c, d });
    })()`).catch((e) => JSON.stringify({ err: e.message }));
    let liteIds = null;
    try { liteIds = JSON.parse(liteSeed); } catch {}
    await cdp.send('Page.reload');
    let liteCards = 0;
    for (let i = 0; i < 120; i += 1) {
      const r = await cdp.evaluate(`(() => {
        // 先把浏览状态摆到「一定能看到首屏卡片」：上一个用例可能留下年份、季度或
        // 只看已收藏 / 高分之类的条件，而 lite 只有最近一年——筛下去就可能 0 张。
        // 本用例要的是「lite 已渲染」，不是「刚好筛选结果非空」。
        const tab = document.querySelector('.navitem[data-tab="all"]');
        if (tab && !tab.classList.contains('active')) tab.click();
        const q = document.getElementById('search');
        if (q && q.value) { q.value = ''; q.dispatchEvent(new Event('input', { bubbles: true })); }
        const y = document.querySelector('#years [data-year="all"]');
        if (y && !y.classList.contains('active')) y.click();
        const cf = document.getElementById('clearFiltersBtn');
        if (cf && !cf.hidden) cf.click();
        return {
          fresh: window.__LITE_PROBE_DOC === 1,
          cards: document.querySelectorAll('#grid .row').length,
        };
      })()`).catch(() => ({ fresh: false, cards: 0 }));
      if (r && r.fresh === true && r.cards > 0) { liteCards = r.cards; break; }
      await sleep(100);
    }
    const liteExport = await cdp.evaluate(`(async () => {
      let captured = null;
      const origCreate = URL.createObjectURL;
      URL.createObjectURL = function (blob) {
        const fr = new FileReader(); fr.onload = () => { captured = String(fr.result); }; fr.readAsText(blob);
        return origCreate.call(URL, blob);
      };
      const origClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {};
      const readyBefore = window.__FULL_DATA_READY === true;
      const exp = document.getElementById('exportBtn');
      if (exp) { exp.hidden = false; exp.click(); }
      await new Promise((r) => setTimeout(r, 800));
      URL.createObjectURL = origCreate;
      HTMLAnchorElement.prototype.click = origClick;
      let p = null; try { p = JSON.parse(captured); } catch (e) {}
      const txt = (document.getElementById('toast').textContent || '');
      return JSON.stringify({
        readyBefore,
        count: p && p.items ? p.items.length : -1,
        ids: p && p.items ? p.items.map((x) => String(x.id)).sort() : [],
        saysMissing: /不在当前数据库中/.test(txt),
        toast: txt.slice(0, 100),
      });
    })()`).catch((e) => JSON.stringify({ err: e.message }));
    let liteExp = {};
    try { liteExp = JSON.parse(liteExport); } catch {}
    const wantIds = liteIds && liteIds.one ? [liteIds.one, liteIds.a, liteIds.b].sort() : [];
    check(
      '全库未就绪时导出备份不丢条目',
      liteCards > 0 && liteExp.readyBefore === false && wantIds.length === 3 &&
      liteExp.count === 3 && JSON.stringify(liteExp.ids) === JSON.stringify(wantIds) &&
      liteExp.saysMissing === false,
      JSON.stringify({ cards: liteCards, want: wantIds, got: liteExp }),
    );

    // CSV / Markdown 要名字才拼得出每行，目录里没有的条目只能跳过——但跳过必须说出来。
    // 全库没就绪时那 2 条旧番正是这种情况：以前静默只导出 1 行、提示也只说「1 部」。
    const liteCsvMd = await cdp.evaluate(`(() => {
      const read = (btn) => {
        document.getElementById(btn).click();
        return document.getElementById('toast').textContent || '';
      };
      return JSON.stringify({ csv: read('exportCsv'), md: read('exportMd') });
    })()`).catch((e) => JSON.stringify({ err: e.message }));
    let liteCsvMdRes = {};
    try { liteCsvMdRes = JSON.parse(liteCsvMd); } catch {}
    check(
      '全库未就绪时 CSV / Markdown 说明少导出了几条',
      /已导出 CSV：1 部（全库数据未就绪，另有 2 条暂无法导出）/.test(liteCsvMdRes.csv || '') &&
      /已导出 Markdown：1 部（全库数据未就绪，另有 2 条暂无法导出）/.test(liteCsvMdRes.md || ''),
      liteCsvMd,
    );

    // 导入用清单里没有的两条旧番：缺陷态下它们会被整条丢掉，正确的实现必须真的落盘
    const liteImport = await cdp.evaluate(`(async () => {
      const payload = { version: 3, items: [
        { id: Number(${JSON.stringify(liteIds && liteIds.c || 0)}), status: 'want' },
        { id: Number(${JSON.stringify(liteIds && liteIds.d || 0)}), status: 'want' },
      ], deleted: {} };
      const dt = new DataTransfer();
      dt.items.add(new File([JSON.stringify(payload)], 'lite.json', { type: 'application/json' }));
      const input = document.getElementById('fileInput');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 900));
      const map = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
      const txt = (document.getElementById('toast').textContent || '');
      return JSON.stringify({
        ready: window.__FULL_DATA_READY === true,
        hasC: !!map[${JSON.stringify(liteIds && liteIds.c || 0)}],
        hasD: !!map[${JSON.stringify(liteIds && liteIds.d || 0)}],
        added: /新增 2 部/.test(txt),
        skipped: /跳过 \\d+ 条无效记录/.test(txt),
        toast: txt.slice(0, 100),
      });
    })()`).catch((e) => JSON.stringify({ err: e.message }));
    let liteImp = {};
    try { liteImp = JSON.parse(liteImport); } catch {}
    check(
      '全库未就绪时导入备份不跳过有效条目',
      liteImp.ready === false && liteImp.hasC === true && liteImp.hasD === true &&
      liteImp.added === true && liteImp.skipped === false,
      liteImport,
    );
    try { await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: liteBlockId }); } catch (e) { /* 已移除 */ }

    // 节目单打开着的时候全库到达：面板里的「上一部/下一部」与相似推荐都是按 DATA 算的，
    // 若停在按 lite 算出来的那一屏，背景已经能翻 10438 部、面板的「上一部」却永远
    // 写着「已是第一部」，用户只能关掉重开才会更新。
    // 造窗口的办法：把 anime-data.js 的请求**扣住**，等节目单打开后再放行；
    // 先清 SW 与 CacheStorage，否则 SW 命中缓存直接放行，窗口根本不存在。
    await cdp.evaluate("(async () => { const rs = await navigator.serviceWorker.getRegistrations(); for (const r of rs) await r.unregister(); const ks = await caches.keys(); for (const k of ks) await caches.delete(k); return true; })()");
    await cdp.evaluate("localStorage.removeItem('yuc_my_anime_v1'); localStorage.removeItem('yuc_prefs_v1'); localStorage.removeItem('yuc_deleted_v1'); true");
    const heldFull = [];
    cdp.listeners.push((msg) => {
      if (msg.method !== 'Fetch.requestPaused') return;
      const { requestId, request } = msg.params;
      if (/anime-data\.js/.test(request.url || '')) heldFull.push(requestId);
      else cdp.send('Fetch.continueRequest', { requestId }).catch(() => {});
    });
    await cdp.send('Network.enable').catch(() => {});
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true }).catch(() => {});
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*anime-data.js*' }] });
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/?detail-window=1#tab=season` });
    let detailCards = 0;
    for (let i = 0; i < 120; i += 1) {
      const n = await cdp.evaluate("document.querySelectorAll('#schedule .row, #grid .row').length").catch(() => 0);
      if (n > 0) { detailCards = n; break; }
      await sleep(80);
    }
    // 全库数据是首屏之后才异步加载的（requestIdleCallback timeout 1200ms / setTimeout 300ms）。
    // 若在请求真正发出前就进入 detailBefore 并放行，heldFull 会为空；随后请求才被 Fetch.pause，
    // 却已错过放行循环，全库永远停在「未就绪」——这正是 CI 慢环境下 held:0、断言超时打红的根因。
    // 因此先轮询等到 anime-data.js 请求确实被扣住（heldFull 非空）再继续，避免依赖固定 sleep 时序。
    let heldWait = 0;
    for (let i = 0; i < 200 && heldFull.length === 0; i += 1) {
      await sleep(100);
      heldWait = i + 1;
    }
    // 年份=全部 + 按时间升序：lite 的第一条不可能是全库的第一条（1990 年的就在库里），
    // 所以「上一部」在只有 lite 时必然禁用，全库到达后必然可用——判据不需要猜数据。
    const detailBefore = await cdp.evaluate(`(async () => {
      document.querySelector('.navitem[data-tab="all"]').click();
      await new Promise((r) => setTimeout(r, 200));
      const s = document.getElementById('sort');
      if (s) { s.value = 'date'; s.dispatchEvent(new Event('change', { bubbles: true })); }
      await new Promise((r) => setTimeout(r, 300));
      const row = document.querySelector('#grid .row');
      if (!row) return JSON.stringify({ err: 'no-row' });
      row.querySelector('.row-link').click();
      await new Promise((r) => setTimeout(r, 200));
      const prev = document.getElementById('detailPrev');
      return JSON.stringify({
        id: row.dataset.id,
        ready: window.__FULL_DATA_READY === true,
        panelHidden: document.getElementById('program').hidden,
        prevDisabled: prev.disabled,
        prevTitle: prev.title,
      });
    })()`).catch((e) => JSON.stringify({ err: e.message }));
    let detailPre = {};
    try { detailPre = JSON.parse(detailBefore); } catch {}
    // 放行被扣住的全库请求，让它在这一刻才到达
    for (const requestId of heldFull) {
      await cdp.send('Fetch.continueRequest', { requestId }).catch(() => {});
    }
    let detailReady = false;
    for (let i = 0; i < 200; i += 1) {
      detailReady = await cdp.evaluate('window.__FULL_DATA_READY === true').catch(() => false);
      if (detailReady) break;
      await sleep(150);
    }
    const detailAfter = await cdp.evaluate(`(() => {
      const prev = document.getElementById('detailPrev');
      return JSON.stringify({
        ready: window.__FULL_DATA_READY === true,
        panelHidden: document.getElementById('program').hidden,
        prevDisabled: prev.disabled,
        prevTitle: prev.title,
      });
    })()`).catch((e) => JSON.stringify({ err: e.message }));
    let detailPost = {};
    try { detailPost = JSON.parse(detailAfter); } catch {}
    check(
      '全库到达后，打开中的节目单重算「上一部/下一部」',
      detailCards > 0 && detailPre.ready === false && detailPre.panelHidden === false &&
      detailPre.prevDisabled === true && detailPost.ready === true &&
      detailPost.panelHidden === false && detailPost.prevDisabled === false &&
      /^上一部：/.test(detailPost.prevTitle || ''),
      JSON.stringify({ rows: detailCards, held: heldFull.length, heldWait, before: detailPre, after: detailPost }),
    );
    await cdp.send('Fetch.disable').catch(() => {});
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: false }).catch(() => {});

    // 第三方数据里的特殊字符：番名来自 Bangumi，构建脚本或 CDN 出问题时这些值不再可信。
    // 每一条渲染路径都是字符串拼接进 innerHTML，任何一处漏 escapeHtml 就是从「标题显示错乱」
    // 到「注入脚本」的同一类缺陷。这里注入一条带引号 / 尖括号 / & / 竖线的条目，
    // 把卡片、搜索高亮、详情、CSV、Markdown 五条路径一次性钉住。
    const hostileDoc = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const HOSTILE = {
          i: 999999001,
          cn: 'HostileTest "quote" <img src=x onerror="window.__pwned=1"> & <b>bold</b> | pipe',
          n: 'Hostile Original <script>window.__pwned=2<\\/script>',
          d: '2026-10-01', p: 'TV', g: '日本', e: 12, s: 7.7, tg: []
        };
        let val = null;
        Object.defineProperty(window, 'ANIME_DATA', {
          configurable: true,
          get() { return val; },
          set(v) {
            if (Array.isArray(v) && !v.some((x) => String(x.i) === '999999001')) v.push(HOSTILE);
            val = v;
          },
        });
        window.__PROBE_HOSTILE_DOC = 1;
      })();`,
    });
    const hostileId = hostileDoc.result.identifier;
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/?hostile=1#tab=all` });
    let hostileCards = 0;
    for (let i = 0; i < 120; i += 1) {
      const n = await cdp.evaluate("window.__PROBE_HOSTILE_DOC === 1 && document.querySelectorAll('#grid .row').length").catch(() => 0);
      if (n > 0) { hostileCards = n; break; }
      await sleep(100);
    }
    const hostileOut = await cdp.evaluate(`(async () => {
      const RAW = 'HostileTest "quote" <img src=x onerror="window.__pwned=1"> & <b>bold</b> | pipe';
      // 等状态而不是等时钟：CI 上 10439 条重排 + 搜索防抖会超过固定 320ms
      // （实测 CI 里这一条曾因「卡片还没渲染出来」整条判红，本地却一直是绿的）
      const waitFor = async (fn, limit) => {
        const t0 = performance.now();
        while (performance.now() - t0 < limit) {
          if (fn()) return true;
          await new Promise((r) => setTimeout(r, 20));
        }
        return false;
      };
      const el = document.getElementById('search');
      // 搜索只在「全部番剧」里才覆盖全库；先把 tab 摆正，避免上一个用例留下的 mine 视图把它筛空。
      // 注意：切 tab 会触发 render + syncControls，而 syncControls 会把输入框改回 state.q（空）——
      // CI 上这一步可能晚于下面那次赋值，于是刚写进去的搜索词被清空（诊断里 q=""、cards=240）。
      // 所以不「设一次就等」：每次轮询都确认输入框里还是这个词，被清掉就再写一次。
      const allTab = document.querySelector('.navitem[data-tab="all"]');
      if (allTab) allTab.click();
      const typeQuery = () => {
        if (el.value !== 'HostileTest') {
          el.value = 'HostileTest';
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }
      };
      typeQuery();
      await waitFor(() => {
        typeQuery();
        const c = document.querySelector('#grid .row[data-id="999999001"]');
        return !!c && c.querySelectorAll('.row-title mark').length > 0;
      }, 5000);
      const card = document.querySelector('#grid .row[data-id="999999001"]');
      const cardTitle = card ? card.querySelector('.row-title') : null;
      const injected = document.querySelectorAll('#grid img[src="x"], #grid .row-title b').length;
      const marks = card ? card.querySelectorAll('.row-title mark').length : 0;
      // 节目单：标题、相似推荐都不允许出现注入节点
      if (card) card.querySelector('.row-link').click();
      await waitFor(() => !document.getElementById('program').hidden &&
        document.getElementById('modalTitle').textContent !== '', 3000);
      const modalText = document.getElementById('modalTitle').textContent;
      const modalInjected = document.querySelectorAll('#program img[src="x"], #modalTitle b').length;
      // 导出：CSV 的引号要成对加倍，Markdown 的竖线要转义
      let csv = '', md = '';
      const origCreate = URL.createObjectURL;
      URL.createObjectURL = function (blob) {
        if (!csv) { const fr = new FileReader(); fr.onload = () => { csv = String(fr.result); }; fr.readAsText(blob); }
        else { const fr = new FileReader(); fr.onload = () => { md = String(fr.result); }; fr.readAsText(blob); }
        return origCreate.call(URL, blob);
      };
      const origClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {};
      // 先把它加入清单，导出才会有这一条（全库检索的行只读，走节目单按钮）
      document.getElementById('detailToggle').click();
      await waitFor(() => document.getElementById('detailToggle').textContent === '移出 · 我的番剧', 3000);
      document.getElementById('exportCsv').click();
      await waitFor(() => csv.length > 0, 3000);
      document.getElementById('exportMd').click();
      await waitFor(() => md.length > 0, 3000);
      URL.createObjectURL = origCreate;
      HTMLAnchorElement.prototype.click = origClick;
      return JSON.stringify({
        pwned: window.__pwned === undefined ? false : window.__pwned,
        titleText: cardTitle ? cardTitle.textContent : null,
        titleExact: cardTitle ? cardTitle.textContent === RAW : false,
        injected, marks,
        modalText: modalText.slice(0, 40),
        modalExact: modalText === RAW,
        modalInjected,
        csvHasDoubledQuotes: csv.indexOf('""quote""') >= 0,
        mdEscapedPipe: md.indexOf('\\\\|') >= 0,
        // 诊断：这条断言偶发红过两次（CI 一次、本地一次，重跑即绿）。真红时靠这几个
        // 字段分辨是「搜索没生效」「注入条目没进数据」还是「列表还没渲染完」。
        diag: {
          q: (document.getElementById('search') || {}).value || '',
          cards: document.querySelectorAll('#grid .row').length,
          hasHostile: (window.ANIME_DATA || []).some((x) => String(x.i) === '999999001'),
          ready: window.__FULL_DATA_READY === true,
          tab: (document.querySelector('.navitem[aria-pressed="true"]') || {}).dataset
            ? document.querySelector('.navitem[aria-pressed="true"]').dataset.tab : '?',
        },
      });
    })()`).catch((e) => JSON.stringify({ err: e.message }));
    let hostileRes = {};
    try { hostileRes = JSON.parse(hostileOut); } catch {}
    check(
      '第三方数据里的特殊字符不会变成 HTML（卡片 / 高亮 / 详情 / 导出）',
      hostileCards > 0 && hostileRes.pwned === false && hostileRes.titleExact === true &&
      hostileRes.injected === 0 && hostileRes.marks > 0 && hostileRes.modalExact === true &&
      hostileRes.modalInjected === 0 && hostileRes.csvHasDoubledQuotes === true &&
      hostileRes.mdEscapedPipe === true,
      hostileOut,
    );
    try { await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: hostileId }); } catch (e) { /* 已移除 */ }

    // 详情打开着的时候，清单被别处改了（这里是另一标签页把它删掉）：弹窗必须跟着重算。
    // 否则按钮还写着「移出我的番剧」，点下去却因为那条已经不在清单里而走成「加入」——
    // 用户以为在移出，实际又加了一条新的（加入时间、进度都重置）。
    // 用真实的 storage 事件路径复现另一个标签页：先直接改盘上的清单与墓碑，再派发事件。
    await cdp.evaluate("localStorage.removeItem('yuc_my_anime_v1'); localStorage.removeItem('yuc_deleted_v1'); localStorage.removeItem('yuc_prefs_v1'); true");
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/?cross-tab-detail=1#tab=season` });
    let crossCards = 0;
    for (let i = 0; i < 120; i += 1) {
      const n = await cdp.evaluate("document.querySelectorAll('#schedule .row, #grid .row').length").catch(() => 0);
      if (n > 0) { crossCards = n; break; }
      await sleep(100);
    }
    const crossTabDetail = await cdp.evaluate(`(async () => {
      const waitFor = async (fn, limit) => {
        const t0 = performance.now();
        while (performance.now() - t0 < limit) {
          if (fn()) return true;
          await new Promise((r) => setTimeout(r, 20));
        }
        return false;
      };
      // 默认落在番组表，先切到全库检索（列表只在 #grid 里渲染）
      document.querySelector('.navitem[data-tab="all"]').click();
      await new Promise((r) => setTimeout(r, 300));
      const card = document.querySelector('#grid .row');
      if (!card) return JSON.stringify({ err: 'no-row' });
      const id = card.dataset.id;
      card.querySelector('.row-link').click();
      await waitFor(() => !document.getElementById('program').hidden, 2000);
      document.getElementById('detailToggle').click();
      await waitFor(() => !document.getElementById('statusOpts').hidden, 2000);
      const beforeText = document.getElementById('detailToggle').textContent;
      const beforeOptsHidden = document.getElementById('statusOpts').hidden;
      // 另一个标签页：把这条件从清单里删掉，写墓碑，然后浏览器会派发 storage 事件
      localStorage.setItem('yuc_my_anime_v1', '{}');
      localStorage.setItem('yuc_deleted_v1', JSON.stringify({ [id]: Date.now() + 5000 }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'yuc_my_anime_v1' }));
      const settled = await waitFor(
        () => document.getElementById('detailToggle').textContent === '加入 · 我的番剧', 3000);
      return JSON.stringify({
        id,
        beforeText,
        beforeOptsHidden,
        settled,
        afterText: document.getElementById('detailToggle').textContent,
        afterOptsHidden: document.getElementById('statusOpts').hidden,
        panelHidden: document.getElementById('program').hidden,
        titleSame: document.getElementById('modalTitle').textContent !== '',
      });
    })()`).catch((e) => JSON.stringify({ err: e.message }));
    let crossRes = {};
    try { crossRes = JSON.parse(crossTabDetail); } catch {}
    check(
      '节目单打开时另一标签页删掉这条，同步为未收藏',
      crossCards > 0 && crossRes.beforeText === '移出 · 我的番剧' && crossRes.beforeOptsHidden === false &&
      crossRes.afterText === '加入 · 我的番剧' && crossRes.afterOptsHidden === true &&
      crossRes.panelHidden === false && crossRes.titleSame === true,
      crossTabDetail,
    );

    // 清空测试数据，避免污染用户清单
    await cdp.evaluate("localStorage.removeItem('yuc_my_anime_v1'); localStorage.removeItem('yuc_prefs_v1'); localStorage.removeItem('yuc_backup_v1'); localStorage.removeItem('yuc_continue_sort_v1'); localStorage.removeItem('yuc_dirty_v1'); localStorage.removeItem('yuc_deleted_v1'); localStorage.removeItem('yuc_gist_v1'); localStorage.removeItem('yuc_backup_warn_v1'); localStorage.removeItem('yuc_views_v1');");

    // 真下载：前面所有导出类断言都把 anchor.click stub 掉、只截 blob 内容，
    // 于是「导出有没有真的落地成文件」从来没验过——而这是数据安全路径上唯一的动作。
    // 放在套件末尾并自带数据准备（先自己加一条），不吃前面用例的状态。
    const dlDir = path.join(ROOT, '.loop', 'tmp', 'verify-dl');
    await rm(dlDir, { recursive: true, force: true });
    await mkdir(dlDir, { recursive: true });
    try {
      await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dlDir })
        .catch(async () => { await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dlDir }); });
      const dlToast = await cdp.evaluate(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const all = document.querySelector('.navitem[data-tab="all"]');
        if (all) all.click();
        await wait(300);
        // 全库检索的行只读：加入走节目单
        let row = null;
        for (let i = 0; i < 60; i += 1) {
          row = document.querySelector('#grid .row');
          if (row) break;
          await wait(100);
        }
        if (!row) return 'no-row';
        row.querySelector('.row-link').click();
        await wait(400);
        document.getElementById('detailToggle').click();
        await wait(400);
        document.getElementById('modalClose').click();
        await wait(250);
        document.getElementById('exportBtn').click();
        await wait(200);
        return document.getElementById('toast').textContent;
      })()`);
      let dlFiles = [];
      for (let i = 0; i < 50; i += 1) {
        dlFiles = await readdir(dlDir).catch(() => []);
        if (dlFiles.some((f) => /\.json$/.test(f))) break;
        await sleep(100);
      }
      const dlName = dlFiles.find((f) => /\.json$/.test(f)) || '';
      let dlParsed = null;
      try { dlParsed = dlName ? JSON.parse(await readFile(path.join(dlDir, dlName), 'utf8')) : null; } catch (e) { dlParsed = null; }
      check(
        '导出备份真的落地成文件（名字与内容都对）',
        /^我的番剧-\d{8}\.json$/.test(dlName) && !!dlParsed && dlParsed.app === 'yuc-anime-list' &&
        Array.isArray(dlParsed.items) && dlParsed.items.length >= 1 && !/失败/.test(dlToast),
        JSON.stringify({ toast: dlToast, files: dlFiles, items: dlParsed ? dlParsed.items.length : null }),
      );
    } finally {
      await rm(dlDir, { recursive: true, force: true });
    }

    // 同步合并不接受远期时间戳：远端（Gist / 别的设备 / 手改的备份）带着「三千年后」的
    // updatedAt 进来时，如果不收拢，这条会永远赢下合并——之后本地怎么改都盖不过它。
    // 导入那条路径早就按 now+1 天收拢了，这里验同步合并那一半（走真实的 storage 事件路径）。
    const futureMerge = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const KEY = 'yuc_my_anime_v1';
      const cur = JSON.parse(localStorage.getItem(KEY) || '{}');
      const id = Object.keys(cur)[0];
      if (!id) return JSON.stringify({ err: 'no-item' });
      const now = Date.now();
      // 「另一端」写下一个远期时间戳的两字段
      const remote = JSON.parse(JSON.stringify(cur));
      remote[id] = { s: 'done', t: now + 864e5 * 365 * 1000, ep: 3, u: now + 864e5 * 365 * 1000 };
      localStorage.setItem(KEY, JSON.stringify(remote));
      localStorage.setItem('yuc_deleted_v1', '{}');
      window.dispatchEvent(new StorageEvent('storage', { key: KEY }));
      await wait(400);
      const after = JSON.parse(localStorage.getItem(KEY) || '{}')[id] || {};
      const cap = now + 864e5 + 5000;
      return JSON.stringify({
        s: after.s, ep: after.ep,
        u: after.u, t: after.t,
        uCapped: after.u <= cap, tCapped: after.t <= cap,
        sane: after.u > now - 864e5,
      });
    })()`).catch((e) => JSON.stringify({ err: e.message }));
    let futureRes = {};
    try { futureRes = JSON.parse(futureMerge); } catch {}
    check(
      '同步合并不接受远期时间戳（更新与加入时间都收拢）',
      // ep 只要求是合法数字：合并会取 max(本地, 远端) 再按总话数收拢（这本就是 v1.6.45 的规则），
      // 这条断言关心的是时间戳，不是进度值。
      futureRes.s === 'done' && typeof futureRes.ep === 'number' && futureRes.ep >= 1 && futureRes.ep <= 3 &&
      futureRes.uCapped === true && futureRes.tCapped === true && futureRes.sane === true,
      futureMerge,
    );

    // 本地存储同样是「人可编辑」的：手改过的 yuc_my_anime_v1 里一个 2126 年的加入时间，
    // 以前会原样出现在详情的「加入」行（归一化当时不收拢），并在合并里永远算最新。
    // 现在 normalizeEntry 统一按 now+1 天收拢——这里从「界面可见的日期」倒过来验。
    const seeded = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const all = document.querySelector('.navitem[data-tab="all"]');
      if (all) all.click();
      let card = document.querySelector('#grid .row');
      for (let i = 0; i < 40 && !card; i += 1) { await wait(100); card = document.querySelector('#grid .row'); }
      if (!card) return JSON.stringify({ err: 'no-card' });
      const id = card.dataset.id;
      const far = Date.now() + 864e5 * 365 * 100;
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify({
        [id]: { s: 'done', t: far, ep: 1, u: far },
      }));
      localStorage.setItem('yuc_deleted_v1', '{}');
      return JSON.stringify({ id });
    })()`).catch((e) => JSON.stringify({ err: e.message }));
    let seedRes = {};
    try { seedRes = JSON.parse(seeded); } catch {}
    await cdp.send('Page.reload');
    for (let i = 0; i < 120; i += 1) {
      if (await cdp.evaluate('window.__FULL_DATA_READY === true').catch(() => false)) break;
      await sleep(200);
    }
    const joinedYear = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const card = document.querySelector('#grid .row[data-id="' + ${JSON.stringify(seedRes.id || '')} + '"]');
      if (!card) return JSON.stringify({ err: 'no-card-after-reload' });
      card.click();
      await wait(300);
      const meta = document.getElementById('detailMeta').textContent || '';
      const m = meta.match(/加入\\s*(\\d{4})/);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return JSON.stringify({ joined: m ? m[1] : null, thisYear: String(new Date().getFullYear()), raw: meta.slice(0, 60) });
    })()`).catch((e) => JSON.stringify({ err: e.message }));
    let joinedRes = {};
    try { joinedRes = JSON.parse(joinedYear); } catch {}
    check(
      '本机手改的远期加入时间也会被收拢（详情不出现未来年份）',
      !!seedRes.id && joinedRes.joined === joinedRes.thisYear,
      joinedYear,
    );
    await cdp.evaluate("localStorage.removeItem('yuc_my_anime_v1'); localStorage.removeItem('yuc_deleted_v1'); true");

    // 远端的远期墓碑：墓碑是「永久删除」的凭证，一个三千年后的墓碑会删掉本地条目、
    // 并以同样的远期值写进本地墓碑——之后用户再怎么加入都会被下一次合并删掉。
    // 导入端早就有「超过 now+1 天就当坏数据丢掉」，同步合并这一半这里补齐。
    // 先重载一次：上面几条用例直接改过 localStorage，页面内存里的清单与磁盘已经分叉，
    // 此时点「加入」可能点到一条「内存里已有」的卡而变成移出。
    await cdp.send('Page.reload');
    for (let i = 0; i < 120; i += 1) {
      if (await cdp.evaluate('window.__FULL_DATA_READY === true').catch(() => false)) break;
      await sleep(200);
    }
    const futureTomb = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const KEY = 'yuc_my_anime_v1';
      const all = document.querySelector('.navitem[data-tab="all"]');
      if (all) all.click();
      await wait(200);
      // 全库检索的行只读：加入走节目单
      let row = document.querySelector('#grid .row');
      for (let i = 0; i < 40 && !row; i += 1) { await wait(100); row = document.querySelector('#grid .row'); }
      if (!row) return JSON.stringify({ err: 'no-row' });
      row.querySelector('.row-link').click();
      await wait(350);
      document.getElementById('detailToggle').click();
      await wait(350);
      document.getElementById('modalClose').click();
      await wait(250);
      const id = Object.keys(JSON.parse(localStorage.getItem(KEY) || '{}'))[0];
      if (!id) return JSON.stringify({ err: 'not-added' });
      // 另一端送来一个三千年后的墓碑
      localStorage.setItem('yuc_deleted_v1', JSON.stringify({ [id]: Date.now() + 864e5 * 365 * 1000 }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'yuc_deleted_v1' }));
      await wait(400);
      const map = JSON.parse(localStorage.getItem(KEY) || '{}');
      const tomb = JSON.parse(localStorage.getItem('yuc_deleted_v1') || '{}');
      return JSON.stringify({
        id,
        stillThere: !!map[id],
        tombStored: tomb[id] || null,
        tombCapped: !tomb[id] || tomb[id] <= Date.now() + 864e5 + 5000,
      });
    })()`).catch((e) => JSON.stringify({ err: e.message }));
    let tombRes = {};
    try { tombRes = JSON.parse(futureTomb); } catch {}
    check(
      '远端的远期墓碑不采信（本地条目不因此被删）',
      !!tombRes.id && tombRes.stillThere === true && tombRes.tombCapped === true,
      futureTomb,
    );
    await cdp.evaluate("localStorage.removeItem('yuc_my_anime_v1'); localStorage.removeItem('yuc_deleted_v1'); true");

    // 集数 +1 追平总话数：toast 提示「已看完」并带撤销，点撤销恢复原状态与集数
    await cdp.evaluate("localStorage.removeItem('yuc_gist_v1'); localStorage.removeItem('yuc_my_anime_v1'); localStorage.removeItem('yuc_deleted_v1'); localStorage.removeItem('yuc_prefs_v1'); true");
    const epSeed = await cdp.evaluate(`(() => {
      const list = (window.__searchProbe && typeof window.__searchProbe.data === 'function')
        ? window.__searchProbe.data() : window.ANIME_DATA;
      const item = (list || []).find((x) => Number(x.e) >= 2);
      if (!item) return '';
      const id = String(item.i);
      const total = Number(item.e);
      const now = Date.now();
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify({
        [id]: { s: 'doing', t: now, ep: total - 1, u: now },
      }));
      return JSON.stringify({ id, total });
    })()`).catch(() => '');
    let epSeedRes = {};
    try { epSeedRes = JSON.parse(epSeed); } catch {}
    let epUndoOut = epSeed;
    if (epSeedRes.id) {
      await cdp.send('Page.reload');
      for (let i = 0; i < 120; i += 1) {
        if (await cdp.evaluate('window.__FULL_DATA_READY === true').catch(() => false)) break;
        await sleep(200);
      }
      epUndoOut = await cdp.evaluate(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const mine = document.querySelector('.navitem[data-tab="mine"]');
        if (mine) mine.click();
        await wait(450);
        const row = document.querySelector('#grid .row[data-id="' + ${JSON.stringify(epSeedRes.id)} + '"]');
        if (!row) return JSON.stringify({ err: 'no-row' });
        row.querySelector('[data-act="epplus"]').click();
        await wait(300);
        const toastText = (document.getElementById('toast').textContent || '').trim();
        const act = document.getElementById('toastAct');
        const hasAct = !!act && act.textContent === '撤销';
        const after = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}')[${JSON.stringify(epSeedRes.id)}] || {};
        if (act) act.click();
        await wait(350);
        const undone = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}')[${JSON.stringify(epSeedRes.id)}] || {};
        return JSON.stringify({
          text: toastText, hasAct, afterEp: after.ep, afterS: after.s, afterT: after.t,
          undoEp: undone.ep, undoS: undone.s, undoT: undone.t,
        });
      })()`).catch((e) => JSON.stringify({ err: e.message }));
    }
    let epUndoRes = {};
    try { epUndoRes = JSON.parse(epUndoOut); } catch {}
    check(
      '集数 +1 达总话数提示已看完且可撤销恢复',
      !!epSeedRes.id && !epUndoRes.err && /已看完/.test(epUndoRes.text || '') && epUndoRes.hasAct === true &&
        epUndoRes.afterEp === epSeedRes.total && epUndoRes.afterS === 'done' &&
        epUndoRes.undoEp === epSeedRes.total - 1 && epUndoRes.undoS === 'doing' &&
        epUndoRes.undoT === epUndoRes.afterT,
      epUndoOut,
    );

    // ---- 本季番组表瓦片「＋1」入口（v1.6.80）----
    // 缺陷：epminus/epinput/epplus 只在「我的番剧」行内与节目单存在，本季番组表的瓦片里没有任何
    // 集数控件——用户看周表想更新进度必须切 tab 逐行找。这里补入口并验两条真行为：
    //   ① 瓦片存在 ＋1，点击走 changeEp 使该番 ep+1，且瓦片上的计数文本同步（3/12 → 4/12）；
    //   ② 瓦片绝对定位不破密度：桌面七栏一屏 8 条、行节距仍 79。
    // 失败条件（怎么证明会真红）：删掉 tileplus 分支 → 没有 .ep-ready 行（no-ready-row）；
    //   把点击改成不调 changeEp → afterEp 仍为 3；计数不接 ep → beforeCount/afterCount 不匹配；
    //   把 ＋1 做成流内元素撑高行高 → pitch != 79；误加常显列/改栅格 → firstCol != 8。
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    await sleep(400);
    // 先在本季表里挑第一条读 id/总话数，种 ep=3 的在看条目，再刷新到本季表操作
    const schedSeed = await cdp.evaluate(`(() => new Promise((resolve) => {
      const nav = document.querySelector('.navitem[data-tab="season"]');
      if (nav) nav.click();
      setTimeout(() => {
        const row = document.querySelector('#schedule .row');
        if (!row) { resolve(JSON.stringify({ err: 'no-sched-row' })); return; }
        const id = row.dataset.id;
        const list = (window.__searchProbe && typeof window.__searchProbe.data === 'function') ? window.__searchProbe.data() : window.ANIME_DATA;
        const item = (list || []).find((x) => String(x.i) === id);
        const total = item ? Number(item.e) || 0 : 0;
        const now = Date.now();
        localStorage.setItem('yuc_my_anime_v1', JSON.stringify({ [id]: { s: 'doing', t: now, ep: 3, u: now } }));
        resolve(JSON.stringify({ id, total }));
      }, 500);
    }))()`).catch((e) => JSON.stringify({ err: e.message }));
    let schedSeedRes = {};
    try { schedSeedRes = JSON.parse(schedSeed); } catch {}
    let schedPillOut = schedSeed;
    if (schedSeedRes.id && !schedSeedRes.err) {
      await cdp.send('Page.reload');
      for (let i = 0; i < 120; i += 1) {
        if (await cdp.evaluate('window.__FULL_DATA_READY === true').catch(() => false)) break;
        await sleep(200);
      }
      schedPillOut = await cdp.evaluate(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const nav = document.querySelector('.navitem[data-tab="season"]');
        if (nav) nav.click();
        for (let i = 0; i < 80; i += 1) {
          if (document.querySelector('#schedule .row.ep-ready')) break;
          await wait(100);
        }
        await wait(300);
        const row = document.querySelector('#schedule .row.ep-ready');
        if (!row) return JSON.stringify({ err: 'no-ready-row' });
        const id = row.dataset.id;
        const btn = row.querySelector('.tileplus');
        if (!btn) return JSON.stringify({ err: 'no-tileplus' });
        const aria = btn.getAttribute('aria-label');
        // 桌面常显回归：未 hover（程序化 eval 不触发 :hover）时 .tileplus 必须可见（opacity>0），
        // 防止将来又被打回 opacity:0「只在 hover 浮现 → 用户不知道有入口」。
        const plusOpacity = parseFloat(getComputedStyle(btn).opacity);
        // 密度：首栏全部行 + 行节距（桌面七栏；一屏 8 条 = 首栏 8 行且 8×79<900 全可见）
        const col = document.querySelector('#schedule .col .rows');
        const colRows = col ? [].slice.call(col.querySelectorAll('.row')) : [];
        const tops = colRows.map((r) => r.getBoundingClientRect().top);
        const pitch = tops.length > 1 ? Math.round(tops[1] - tops[0]) : 0;
        const firstCol = colRows.length;
        // 重叠：＋1 与标题 / 评分 / 话数（getBoundingClientRect 判交叠）
        const rect = (el) => (el ? el.getBoundingClientRect() : null);
        const inter = (a, b) => !!(a && b) && !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
        const br = rect(btn);
        const titleR = rect(row.querySelector('.row-title'));
        const items = [].slice.call(row.querySelectorAll('.row-num .m-item'));
        const scoreR = rect(items[0]);
        const epsR = rect(items[1]);
        const overlaps = inter(br, titleR) || inter(br, scoreR) || inter(br, epsR);
        const hitW = br ? Math.round(br.width) : 0;
        const hitH = br ? Math.round(br.height) : 0;
        const beforeCount = row.querySelector('.tileep-count') ? row.querySelector('.tileep-count').textContent : null;
        const beforeEp = (JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}')[id] || {}).ep;
        btn.click();
        await wait(320);
        const row2 = document.querySelector('#schedule .row[data-id="' + id + '"]');
        const afterCount = row2 && row2.querySelector('.tileep-count') ? row2.querySelector('.tileep-count').textContent : null;
        const afterEp = (JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}')[id] || {}).ep;
        // 未收藏瓦片「＋想看」：找一条未收藏（无 .ep-ready、无 .tileplus）的行，点击后该行应变
        // 「已收藏 + ＋1」形态（.ep-ready + .tileplus），且写入 want 状态（复用 quickWant 链路）。
        const wantBtn = document.querySelector('#schedule .row:not(.ep-ready) .tilewant');
        let want = { found: !!wantBtn };
        if (wantBtn) {
          const wrow = wantBtn.closest('.row');
          const wid = wrow.dataset.id;
          want.label = wantBtn.getAttribute('aria-label');
          want.beforeReady = wrow.classList.contains('ep-ready');
          wantBtn.click();
          await wait(500);
          const wrow2 = document.querySelector('#schedule .row[data-id="' + wid + '"]');
          want.afterReady = !!(wrow2 && wrow2.classList.contains('ep-ready'));
          want.afterHasPlus = !!(wrow2 && wrow2.querySelector('.tileplus'));
          want.afterS = (JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}')[wid] || {}).s || null;
          want.toastUndo = !!(document.getElementById('toast') && document.getElementById('toastAct'));
        }
        return JSON.stringify({ id, aria, beforeCount, afterCount, beforeEp, afterEp, plusOpacity, firstCol, pitch, overlaps, hitW, hitH, want });
      })()`).catch((e) => JSON.stringify({ err: e.message }));
    }
    let sres = {};
    try { sres = JSON.parse(schedPillOut); } catch {}
    const cntOk = schedSeedRes.total > 0
      ? (sres.beforeCount === '3/' + schedSeedRes.total && sres.afterCount === '4/' + schedSeedRes.total)
      : (sres.beforeCount === '3' && sres.afterCount === '4');
    check(
      '本季番组表瓦片「＋1」点击后 ep+1 且瓦片计数同步更新',
      !!schedSeedRes.id && !schedSeedRes.err && !sres.err &&
        /看到第 3 话，\+1/.test(sres.aria || '') &&
        sres.beforeEp === 3 && sres.afterEp === 4 && cntOk &&
        sres.hitW >= 28 && sres.hitH >= 28 && sres.overlaps === false,
      schedPillOut,
    );
    check(
      '本季番组表一屏 8 条 / 行节距 79 未变（瓦片加 ＋1 不破密度）',
      !sres.err && sres.firstCol === 8 && sres.pitch === 79,
      JSON.stringify({ firstCol: sres.firstCol, pitch: sres.pitch }),
    );
    // 桌面常显回归（防退化）：未 hover 时 .tileplus 必须可见（opacity>0）。
    // 失败条件：改回 opacity:0（默认隐藏、只在 hover 浮现）→ plusOpacity 变 0 即红。
    check(
      '本季番组表瓦片「＋1」桌面未 hover 也可见（.tileplus opacity>0）',
      !sres.err && typeof sres.plusOpacity === 'number' && sres.plusOpacity > 0,
      JSON.stringify({ plusOpacity: sres.plusOpacity }),
    );
    // 未收藏瓦片「＋想看」入口：存在，点击后该行变「已收藏 + ＋1」形态，写入 want，且 toast 带撤销。
    // 失败条件：删掉 tilewant 分支 → want.found=false；点击不调 quickWant → afterReady/afterS 不符。
    check(
      '本季番组表未收藏瓦片有「＋想看」且点击后变「已收藏+＋1」',
      !sres.err && sres.want && sres.want.found === true && sres.want.beforeReady === false &&
        sres.want.afterReady === true && sres.want.afterHasPlus === true &&
        sres.want.afterS === 'want' && sres.want.toastUndo === true,
      JSON.stringify(sres.want),
    );
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    await cdp.evaluate("localStorage.removeItem('yuc_my_anime_v1'); localStorage.removeItem('yuc_deleted_v1'); true");
    await sleep(200);

    // 同步状态常驻按钮：未配置时显示「仅本机」，点击打开云同步设置
    const syncStateBtn = await cdp.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const mine = document.querySelector('.navitem[data-tab="mine"]');
      if (mine) mine.click();
      await wait(350);
      const btn = document.getElementById('syncState');
      const bar = document.getElementById('minebar');
      if (!btn) return JSON.stringify({ err: 'no-btn' });
      const before = {
        tag: btn.tagName, text: (btn.textContent || '').trim(), hidden: btn.hidden,
        visible: !!(bar && !bar.hidden),
      };
      btn.click();
      await wait(300);
      const modalOpen = !document.getElementById('syncModal').hidden;
      const mask = document.getElementById('syncMask');
      if (mask) mask.click();
      await wait(200);
      return JSON.stringify(Object.assign(before, { modalOpen }));
    })()`).catch((e) => JSON.stringify({ err: e.message }));
    let syncStateRes = {};
    try { syncStateRes = JSON.parse(syncStateBtn); } catch {}
    check(
      '同步状态按钮常驻显示「仅本机」，点击打开设置',
      !syncStateRes.err && syncStateRes.tag === 'BUTTON' && syncStateRes.text === '仅本机' &&
        syncStateRes.hidden === false && syncStateRes.visible === true && syncStateRes.modalOpen === true,
      syncStateBtn,
    );
    await cdp.evaluate("localStorage.removeItem('yuc_my_anime_v1'); localStorage.removeItem('yuc_deleted_v1'); localStorage.removeItem('yuc_gist_v1'); localStorage.removeItem('yuc_prefs_v1'); true");

    // 调试探针只在 ?debug=1 或本机挂载。这里用 ?debug=0 强制走「关」这条路径，
    // 断言生产口径（探针与就绪标记都不存在）；再回到默认路径确认「开」仍然成立——
    // 只测「关」的话，把探针误删成永不挂载也会绿，而本机所有门禁脚本都依赖它。
    const probeShape = "JSON.stringify({ probe: typeof window.__searchProbe, ready: typeof window.__FULL_DATA_READY })";
    const waitRows = async () => {
      for (let i = 0; i < 120; i += 1) {
        const n = await cdp.evaluate("document.querySelectorAll('#schedule .row, #grid .row').length").catch(() => 0);
        if (n > 0) return n;
        await sleep(100);
      }
      return 0;
    };
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/?debug=0#tab=season` });
    const probeOffCards = await waitRows();
    const probeOff = await cdp.evaluate(probeShape).catch((e) => JSON.stringify({ err: e.message }));
    check(
      '调试探针在 ?debug=0 下不挂载（生产域名口径）',
      probeOffCards > 0 && probeOff === '{"probe":"undefined","ready":"undefined"}',
      probeOff,
    );
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/#tab=season` });
    const probeOnCards = await waitRows();
    const probeOn = await cdp.evaluate(probeShape).catch((e) => JSON.stringify({ err: e.message }));
    check(
      '调试探针在本机默认路径下仍挂载（门禁脚本依赖）',
      probeOnCards > 0 && probeOn === '{"probe":"object","ready":"boolean"}',
      probeOn,
    );
  } finally {
    try { ws?.close(); } catch {}
    killBrowserTree(child, profile);
    server.close();
    if (!KEEP) {
      // taskkill 返回时浏览器可能仍有句柄未释放，立刻 rm 会 EBUSY；等一小会儿再清
      await sleep(600);
      try { await rm(profile, { recursive: true, force: true }); } catch {}
    }
    emergencyCleanup = null;
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) {
    console.log('失败项：' + failed.map((f) => f.name).join('、'));
    process.exitCode = 1;
  }
}

// 整体看门狗：避免 CI 上静默挂死直到 workflow 超时（默认 8 分钟，可用 VERIFY_TIMEOUT_MS 调整）
const WATCHDOG_MS = envNumber('VERIFY_TIMEOUT_MS', 8 * 60 * 1000, { min: 60000, max: 6 * 3600000 });
const watchdog = setTimeout(() => {
  console.error(`验收看门狗触发：超过 ${WATCHDOG_MS / 60000} 分钟未结束`);
  console.error(`已完成 ${results.length} 项，最后一项：${results[results.length - 1]?.name || '无'}`);
  // 直接 exit 会绕过 main 的 finally：先把浏览器树/server/profile 收掉再退。
  if (emergencyCleanup) { try { emergencyCleanup(); } catch {} }
  process.exit(1);
}, WATCHDOG_MS);
watchdog.unref?.();

main()
  .catch((err) => {
    console.error('验收异常：' + err.message);
    process.exitCode = 1;
  })
  .finally(() => {
    clearTimeout(watchdog);
    // 主动退出：WebSocket / 浏览器子进程 / HTTP server 可能残留事件循环引用，
    // 导致验收跑完后 node 进程不退出（CI 上曾挂到 workflow 超时）。
    setImmediate(() => process.exit(process.exitCode || 0));
  });
