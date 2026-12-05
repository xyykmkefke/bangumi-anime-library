// 性能基线：测量首屏可交互、交互响应与弱网表现，输出可对比的数字
// 与其他检查的分工：verify 判定"功能对不对"，本脚本记录"快不快"。
// 用法：node scripts/perf-baseline.mjs [--json]
// 退出码 0 = 全部指标在预算内；1 = 有指标超预算

import { readFile, rm, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { profileDir, disposeProfile } from './profile-dir.mjs';
import { assertFlags, envChromePath } from './args.mjs';
import { startStaticServer } from './static-server.mjs';
import { acquireBrowserLock } from './browser-lock.mjs';


// 参数校验先于一切：拼错的开关不能被当成「没传」（见 scripts/args.mjs）
assertFlags({ flags: ['--json'] });
const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 8795;
const CDP_PORT = 9341;
const AS_JSON = process.argv.includes('--json');

// 预算：超过即视为性能退化（本机无缓存、绕过 SW 的冷启动口径）
const BUDGET = {
  fcp: 800,             // 首次内容绘制
  cards: 1500,          // 首屏卡片可交互
  dcl: 1500,            // DOMContentLoaded
  interaction: 100,     // 单次交互响应（任意一项）
  // 搜索类单独预算：输入框有 140ms 防抖（产品刻意行为），端到端计时必然含它，
  // 用 100ms 会把它判成性能退化。400ms = 防抖 + 渲染 + 余量。
  search: 400,
  slow3gCards: 25000,   // Slow 3G 下首屏卡片可交互
};

const BROWSERS = [
  envChromePath(),
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
].filter(Boolean);

;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getDebugPage() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json`);
      const list = await res.json();
      // 只认本轮本地服务器上的页面：端口被残留实例占用时，随便挑一个 page
      // 会把上一轮/别的浏览器当成被测对象，得到一份来源不明的数字。
      const page = list.find((t) => t.type === 'page'
        && String(t.url).startsWith(`http://127.0.0.1:${PORT}/`) && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch {}
    await sleep(200);
  }
  throw new Error('未找到本轮页面（调试端口上只有非目标页）');
}

function createCdp(ws) {
  let seq = 0;
  const pending = new Map();
  const TIMEOUT = 40000;
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, timer } = pending.get(msg.id);
      clearTimeout(timer);
      pending.delete(msg.id);
      resolve(msg);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP ${method} 超时`));
      }, TIMEOUT);
      pending.set(id, { resolve, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.result?.exceptionDetails) {
      throw new Error('页面异常: ' + (res.result.exceptionDetails.exception?.description || ''));
    }
    return res.result?.result?.value;
  };
  return { send, evaluate };
}

const metrics = [];
function record(key, label, value, budget, unit = 'ms') {
  const ok = value != null && value <= budget;
  metrics.push({ key, label, value, budget, unit, ok });
  const shown = value == null ? 'n/a' : value;
  const flag = value == null ? '?' : ok ? '✓' : '✗';
  if (!AS_JSON) {
    console.log(
      `  ${flag} ${label.padEnd(30)} ${String(shown).padStart(7)} ${unit}` +
        `  (预算 ${budget}${unit})`,
    );
  }
}

async function main() {
  const browser = BROWSERS.find((p) => existsSync(p));
  if (!browser) throw new Error('未找到 Edge/Chrome');
  // 锁必须先拿：删 profile 与绑端口都是破坏性准备，原顺序下并发/残留实例会
  // 删掉正在运行那一轮的 profile 或直接 EADDRINUSE。profile 也每轮唯一。
  await acquireBrowserLock({ label: 'perf-baseline', quiet: AS_JSON });
  // 调试端口被残留浏览器占用时，新实例会静默退出、脚本连到旧页面上测量。
  // 先探测再 spawn，把「测了别人的页面」变成明确失败。
  const portBusy = await fetch(`http://127.0.0.1:${CDP_PORT}/json`).then(() => true).catch(() => false);
  if (portBusy) throw new Error(`调试端口 ${CDP_PORT} 已被占用（可能有残留浏览器），请先关闭后重试`);
  const profile = profileDir('perf-baseline-' + process.pid + '-' + Date.now());
  await rm(profile, { recursive: true, force: true });
  const server = await startStaticServer(ROOT, PORT);
  let child = null;
  let ws = null;

  try {
    child = spawn(browser, [
      '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
      ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${profile}`,
      '--window-size=1440,1100',
      `http://127.0.0.1:${PORT}/`,
    ], { stdio: 'ignore' });

    const page = await getDebugPage();
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const cdp = createCdp(ws);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Network.enable');

    // 冷启动口径：禁用 HTTP 缓存 + 绕过 Service Worker + 屏蔽远程封面
    // （封面来自第三方图床，慢是可预期的；不屏蔽会把 load 拖到十几秒，掩盖真实渲染性能）
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    await cdp.send('Network.setBypassServiceWorker', { bypass: true });
    await cdp.send('Network.setBlockedURLs', { urls: ['*://bgmimg.*', '*://*.anibt.net/*'] });

    if (!AS_JSON) console.log('\n[冷启动 · 无缓存 · 绕过 SW · 屏蔽封面图]');
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/?perf=cold` });

    // 只等 DOM 就绪，不等 load
    for (let i = 0; i < 300; i += 1) {
      try {
        const r = await cdp.evaluate(`({ href: location.href, ready: document.readyState })`);
        if (r.href.includes('perf=cold') && r.ready !== 'loading') break;
      } catch {}
      await sleep(100);
    }

    let timing = null;
    for (let i = 0; i < 100; i += 1) {
      try {
        timing = await cdp.evaluate(`(() => {
          if (!location.href.includes('perf=cold')) return null;
          const nav = performance.getEntriesByType('navigation')[0];
          if (!nav || !nav.domContentLoadedEventEnd) return null;
          const fcp = performance.getEntriesByName('first-contentful-paint')[0];
          const res = performance.getEntriesByType('resource');
          return {
            dcl: Math.round(nav.domContentLoadedEventEnd),
            fcp: fcp ? Math.round(fcp.startTime) : null,
            transferKB: Math.round(res.reduce((s, r) => s + (r.transferSize || 0), 0) / 1024),
            jsKB: Math.round(res.filter((r) => r.initiatorType === 'script')
              .reduce((s, r) => s + (r.transferSize || 0), 0) / 1024),
          };
        })()`);
        if (timing) break;
      } catch {}
      await sleep(100);
    }

    record('fcp', 'FCP 首次内容绘制', timing?.fcp, BUDGET.fcp);
    record('dcl', 'DOMContentLoaded', timing?.dcl, BUDGET.dcl);

    // 首屏卡片可交互（页面内时间戳，不含外部轮询开销）
    let cards = null;
    for (let i = 0; i < 300; i += 1) {
      try {
        const r = await cdp.evaluate(`(() => {
          if (!location.href.includes('perf=cold')) return null;
          const n = document.querySelectorAll('#grid .card').length;
          return n > 0 ? { count: n, at: Math.round(performance.now()) } : null;
        })()`);
        if (r) { cards = r; break; }
      } catch {}
      await sleep(30);
    }
    record('cards', '首屏卡片可交互', cards?.at, BUDGET.cards);

    if (!AS_JSON && timing) {
      console.log(`     传输 ${timing.transferKB} KB（其中 JS ${timing.jsKB} KB）· 首屏 ${cards?.count ?? 0} 张卡片`);
    }

    // 交互响应
    if (!AS_JSON) console.log('\n[交互响应 · 热态]');
    for (let i = 0; i < 200; i += 1) {
      const n = await cdp.evaluate("document.querySelectorAll('#grid .card .card-link').length").catch(() => 0);
      if (n > 0) break;
      await sleep(100);
    }
    // 等全库数据就绪再测交互：3.3MB 解析 + 数百卡重排在 idle 回调里，
    // 不等它会把后台工作算进交互耗时（100ms 预算下偶发假失败）。
    for (let i = 0; i < 150; i += 1) {
      const ready = await cdp.evaluate('window.__FULL_DATA_READY === true').catch(() => false);
      if (ready) break;
      await sleep(100);
    }
    await sleep(600);

    const probes = await cdp.evaluate(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const waitFor = async (fn, limit) => {
        const t0 = performance.now();
        while (performance.now() - t0 < limit) { if (fn()) return true; await sleep(10); }
        return false;
      };
      const median = (arr) => {
        const v = arr.filter((x) => x != null).sort((a, b) => a - b);
        return v.length ? v[Math.floor(v.length / 2)] : null;
      };
      const modal = () => document.getElementById('modal');
      const snap = () => (document.getElementById('resultCount') || {}).textContent + '|'
        + (((document.querySelector('#grid .card[data-id]') || {}).dataset) || {}).id;
      const out = {};
      if (!document.querySelector('#grid .card .card-link')) return { error: 'no-card' };

      // 详情：到弹窗真正可见为止（含点击后的渲染），跑 3 次取中位数
      const detailRuns = [];
      for (let i = 0; i < 3; i += 1) {
        const card = document.querySelector('#grid .card .card-link');
        if (!card) { detailRuns.push(null); break; }
        const t = performance.now();
        card.click();
        const ok = await waitFor(() => modal() && !modal().hidden, 2000);
        detailRuns.push(ok ? Math.round(performance.now() - t) : null);
        const closeBtn = document.getElementById('modalClose') || document.querySelector('#modal [data-close]');
        if (closeBtn) closeBtn.click(); else if (modal()) modal().click();
        await waitFor(() => !modal() || modal().hidden, 1500);
        await sleep(120);
      }
      out.openDetail = median(detailRuns);

      // 搜索/清空：到结果栏或首卡真的变化/恢复为止，跨过 140ms 防抖与渲染
      const input = document.getElementById('search');
      const base = snap();
      const searchRuns = [];
      const clearRuns = [];
      for (let i = 0; i < 3; i += 1) {
        const t1 = performance.now();
        input.value = '之';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        const changed = await waitFor(() => snap() !== base, 2500);
        searchRuns.push(changed ? Math.round(performance.now() - t1) : null);
        const t2 = performance.now();
        input.value = '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        const restored = await waitFor(() => snap() === base, 2500);
        clearRuns.push(restored ? Math.round(performance.now() - t2) : null);
        await sleep(100);
      }
      out.search = median(searchRuns);
      out.clearSearch = median(clearRuns);

      // 年份：切到非当前年份并等 active 真的换过去；量完切回原年份
      const activeOf = () => {
        const b = [...document.querySelectorAll('#years .pill')].find((x) => x.classList.contains('active'));
        return b ? b.dataset.year : null;
      };
      const originalYear = activeOf();
      const yearRuns = [];
      for (let i = 0; i < 3; i += 1) {
        const pills = [...document.querySelectorAll('#years .pill')];
        const target = pills.find((b) => !b.classList.contains('active') && b.dataset.year !== 'all')
          || pills.find((b) => !b.classList.contains('active'));
        if (!target) { yearRuns.push(null); break; }
        const want = target.dataset.year;
        const t = performance.now();
        target.click();
        const ok = await waitFor(() => activeOf() === want, 2500);
        yearRuns.push(ok ? Math.round(performance.now() - t) : null);
        const back = [...document.querySelectorAll('#years .pill')].find((b) => b.dataset.year === originalYear);
        if (back) back.click();
        await waitFor(() => activeOf() === originalYear, 2500);
        await sleep(100);
      }
      out.switchYear = median(yearRuns);

      // 主题：切到另一个主题并等 data-theme 变化；量完切回
      const themeRuns = [];
      for (let i = 0; i < 3; i += 1) {
        const root = document.documentElement;
        const prev = root.getAttribute('data-theme');
        const t = performance.now();
        document.getElementById('themeBtn').click();
        const ok = await waitFor(() => root.getAttribute('data-theme') !== prev, 1500);
        themeRuns.push(ok ? Math.round(performance.now() - t) : null);
        document.getElementById('themeBtn').click();
        await waitFor(() => root.getAttribute('data-theme') === prev, 1500);
        await sleep(80);
      }
      out.switchTheme = median(themeRuns);
      return out;
    })()`);

    // 探针没跑起来时不能只打一行「跳过」：那会让 5 条交互指标从 metrics 里消失，
  // 剩下 4 项达标就输出「4/4 在预算内」exit 0——交互性能其实没测。
    // 统一 record：取不到的值为 undefined/null，由 record 判为失败。
    if (probes?.error) console.error(`  [失败] 交互探针未就绪：${probes.error}`);
    record('i-detail', '打开详情弹窗', probes?.openDetail, BUDGET.interaction);
    record('i-search', '输入搜索词', probes?.search, BUDGET.search);
    record('i-clear', '清空搜索', probes?.clearSearch, BUDGET.search);
    record('i-year', '切换年份', probes?.switchYear, BUDGET.interaction);
    record('i-theme', '切换主题', probes?.switchTheme, BUDGET.interaction);

    // 弱网
    if (!AS_JSON) console.log('\n[弱网 Slow 3G]');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 400,
      downloadThroughput: (400 * 1024) / 8,
      uploadThroughput: (400 * 1024) / 8,
    });
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/?perf=slow` });

    let slow = null;
    for (let i = 0; i < 300; i += 1) {
      try {
        const r = await cdp.evaluate(`(() => {
          if (!location.href.includes('perf=slow')) return null;
          const n = document.querySelectorAll('#grid .card').length;
          return n > 0 ? { count: n, at: Math.round(performance.now()) } : null;
        })()`);
        if (r) { slow = r; break; }
      } catch {}
      await sleep(200);
    }
    record('slow3g', 'Slow 3G 首屏可交互', slow?.at, BUDGET.slow3gCards);

    await cdp.send('Network.emulateNetworkConditions', {
      offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
    });

    const failed = metrics.filter((m) => !m.ok);
    if (AS_JSON) {
      console.log(JSON.stringify({ metrics, failed: failed.length }, null, 2));
    } else {
      console.log(`\n结果：${metrics.length - failed.length}/${metrics.length} 在预算内`);
      if (failed.length) {
        console.log('超预算项：');
        for (const m of failed) console.log(`  - ${m.label}：${m.value ?? 'n/a'}${m.unit} > ${m.budget}${m.unit}`);
      }
    }
    process.exitCode = failed.length ? 1 : 0;
  } finally {
    try { ws?.close(); } catch {}
    server.close();
    await disposeProfile(profile, child);
  }
}

main().catch((e) => {
  console.error('性能基线失败:', e.message);
  process.exitCode = 1;
});
