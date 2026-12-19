// 无障碍（a11y）扫描：启动本地静态服务 + 无头浏览器，通过 CDP 注入 axe-core，
// 对本季番组表 / 全库检索 / 节目单详情三个视图跑 WCAG 2 A/AA 检查。
// 用法：node scripts/a11y.mjs [--check] [--keep]
//   --check  存在 serious / critical 级 violation 时以 1 退出（CI 硬门禁可选）
//   --keep   保留临时浏览器 profile，便于排查
//
// 为什么报告模式：CI 里默认只跑 `node scripts/a11y.mjs`（不带 --check），
// 把 axe 的 critical/serious 打印出来供人工跟进，但**不设红**——存量无障碍债
// 不该反过来卡住每一次提交。需要门禁时再显式加 --check。
//
// axe 注入方式：axe-core 是纯前端库，读 node_modules/axe-core/axe.min.js 源码经 CDP
// Runtime.evaluate 注入页面（等同 DevTools 控制台执行，不经过 <script> 标签，故不受
// 页面 CSP script-src 白名单限制），再在页面里跑 axe.run(document, runOnly wcag2a/wcag2aa)。
//
// 静态服务与浏览器启停复用本仓既有工具：static-server（MIME / 路径穿越防护 / no-store）、
// profile-dir（profile 落 .loop/tmp、杀进程树）、browser-lock（跨仓浏览器互斥）。
import { readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { profileDir, killBrowserTree } from './profile-dir.mjs';
import { assertFlags, envChromePath } from './args.mjs';
import { startStaticServer } from './static-server.mjs';
import { acquireBrowserLock } from './browser-lock.mjs';

assertFlags({ flags: ['--check', '--keep'] });
const CHECK = process.argv.includes('--check');
const KEEP = process.argv.includes('--keep');

const ROOT = path.resolve(import.meta.dirname, '..');
// 端口与 verify（8788/9334）分开默认值，避免同机并行时互相顶掉；仍按占用自动顺延。
const BASE_PORT = Number(process.env.BGM_A11Y_PORT) || 8812;
const BASE_CDP_PORT = Number(process.env.BGM_A11Y_CDP_PORT) || 9336;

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findBrowser() {
  const found = EDGE_CANDIDATES.find((p) => existsSync(p));
  if (!found) throw new Error('未找到 Edge/Chrome，可执行文件不存在（可设 CHROME_PATH）');
  return found;
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(port, '127.0.0.1');
  });
}

// 从 base 起找一个空闲端口（顺延），避免固定端口被残留进程占用时静默连到旧实例。
async function pickFreePort(base, tries = 40) {
  for (let i = 0; i < tries; i += 1) {
    const p = base + i;
    if (await isPortFree(p)) return p;
  }
  throw new Error(`从 ${base} 起连续 ${tries} 个端口都被占用`);
}

async function getDebugPage(cdpPort, httpPort) {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json`);
      const pages = await res.json();
      const page = pages.find((t) => t.type === 'page' && String(t.url).includes(`:${httpPort}`));
      if (page && page.webSocketDebuggerUrl) return page;
    } catch {}
    await sleep(250);
  }
  throw new Error('无法连接到浏览器调试端口');
}

function createCdp(ws) {
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const id = ++seq;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.result?.exceptionDetails) {
      const detail = res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text;
      throw new Error('页面脚本异常：' + JSON.stringify(detail));
    }
    return res.result?.result?.value;
  };
  return { send, evaluate };
}

const AXE_PATH = path.join(ROOT, 'node_modules', 'axe-core', 'axe.min.js');
if (!existsSync(AXE_PATH)) {
  throw new Error('缺少 axe-core：请先在仓库根执行 `npm i -D axe-core`');
}
const AXE_SRC = await readFile(AXE_PATH, 'utf8');

async function ensureAxe(cdp) {
  const t = await cdp.evaluate('typeof window.axe');
  if (t === 'object' || t === 'function') return;
  await cdp.evaluate(AXE_SRC);
  const t2 = await cdp.evaluate('typeof window.axe');
  if (t2 !== 'object' && t2 !== 'function') throw new Error('axe 注入失败（typeof window.axe=' + t2 + '）');
}

async function waitFor(cdp, expr, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await cdp.evaluate(expr)) return true;
    } catch {}
    await sleep(200);
  }
  return false;
}

// 在页面内跑 axe，返回精简后的 violations（目标选择器取前 3 个，避免超长）。
async function scan(cdp) {
  return cdp.evaluate(`(async () => {
    const r = await axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa'] } });
    return r.violations.map((v) => ({
      id: v.id,
      impact: v.impact || 'unknown',
      help: v.help,
      helpUrl: v.helpUrl,
      count: v.nodes.length,
      targets: v.nodes.slice(0, 3).map((n) => Array.isArray(n.target) ? n.target.join(' ') : String(n.target)),
      sampleHtml: v.nodes[0] ? String(v.nodes[0].html).slice(0, 160) : '',
    }));
  })()`);
}

const IMPACT_ORDER = ['critical', 'serious', 'moderate', 'minor'];

async function main() {
  const browser = findBrowser();
  const profile = profileDir('bangumi-a11y-' + process.pid + '-' + Date.now());

  const port = await pickFreePort(BASE_PORT);
  if (port !== BASE_PORT) console.log(`提示：端口 ${BASE_PORT} 被占用，改用 ${port}`);
  const cdpPort = await pickFreePort(BASE_CDP_PORT);
  if (cdpPort !== BASE_CDP_PORT) console.log(`提示：CDP 端口 ${BASE_CDP_PORT} 被占用，改用 ${cdpPort}`);

  const server = await startStaticServer(ROOT, port);
  let child = null;
  let ws = null;

  try {
    await acquireBrowserLock({ label: 'bangumi-a11y' });
    child = spawn(
      browser,
      [
        '--headless=new',
        '--disable-gpu',
        '--hide-scrollbars',
        '--no-first-run',
        '--disable-extensions',
        '--disable-component-extensions-with-background-pages',
        ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${profile}`,
        '--window-size=1440,1100',
        `http://127.0.0.1:${port}/`,
      ],
      { stdio: 'ignore' },
    );

    const page = await getDebugPage(cdpPort, port);
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = reject;
    });
    const cdp = createCdp(ws);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    const ready = await waitFor(cdp, 'window.__FULL_DATA_READY === true');
    if (!ready) console.log('提示：未等到 __FULL_DATA_READY，仍按当前 DOM 扫描（数据可能不完整）');
    await ensureAxe(cdp);

    // 取一个真实番剧 id 用于打开节目单/详情视图（从当前已渲染行里取，稳健不依赖内部数据结构）。
    const detailId = await cdp.evaluate(`(() => {
      const row = document.querySelector('#schedule .row[data-id], #grid .row[data-id]');
      const id = row && row.getAttribute('data-id');
      return id && /^\\d+$/.test(id) ? id : '';
    })()`);

    const views = [
      {
        name: '本季番组表 (#/)',
        go: async () => {
          await cdp.evaluate(`(() => { location.hash = ''; })()`);
          await waitFor(
            cdp,
            `window.__FULL_DATA_READY === true && document.querySelectorAll('#schedule .row').length > 0`,
          );
          await sleep(500);
        },
      },
      {
        name: '全库检索 (#tab=all)',
        go: async () => {
          await cdp.evaluate(`(() => { location.hash = 'tab=all'; })()`);
          await waitFor(cdp, `window.__FULL_DATA_READY === true && document.querySelectorAll('#grid .row').length > 0`);
          await sleep(600);
        },
      },
      {
        name: `节目单/详情 (d=${detailId || '?'})`,
        go: async () => {
          if (!detailId) return;
          await cdp.evaluate(`(() => { location.hash = 'd=' + ${JSON.stringify(detailId)}; })()`);
          await waitFor(cdp, `(() => {
            const m = document.getElementById('program');
            const t = document.getElementById('modalTitle');
            return m && !m.hidden && t && t.textContent.trim().length > 0;
          })()`);
          await sleep(700);
        },
      },
    ];

    const perView = [];
    for (const v of views) {
      await v.go();
      const violations = await scan(cdp);
      perView.push({ name: v.name, violations });
    }

    const tally = { critical: 0, serious: 0, moderate: 0, minor: 0, unknown: 0 };
    for (const { name, violations } of perView) {
      console.log(`\n== ${name}：${violations.length} 类 violation`);
      const sorted = [...violations].sort(
        (a, b) => IMPACT_ORDER.indexOf(a.impact) - IMPACT_ORDER.indexOf(b.impact),
      );
      for (const v of sorted) {
        tally[v.impact] = (tally[v.impact] || 0) + 1;
        console.log(`  [${v.impact}] ${v.id} ×${v.count} —— ${v.help}`);
        for (const t of v.targets) console.log(`      选择器：${t}`);
        console.log(`      参考：${v.helpUrl}`);
      }
      if (!violations.length) console.log('  （无）');
    }

    const total = perView.reduce((n, v) => n + v.violations.length, 0);
    console.log(
      `\n汇总：${total} 类 violation —— critical ${tally.critical} / serious ${tally.serious} / `
      + `moderate ${tally.moderate} / minor ${tally.minor}`,
    );

    const blocking = tally.critical + tally.serious;
    if (CHECK && blocking > 0) {
      console.error(`\nFAIL：存在 ${blocking} 类 critical/serious violation（--check 门禁不通过）`);
      process.exitCode = 1;
    } else {
      console.log(CHECK ? '\nPASS：无 critical/serious violation' : '\n（未启用 --check，仅报告，不设红）');
    }
  } finally {
    try { ws?.close(); } catch {}
    killBrowserTree(child, profile);
    await new Promise((resolve) => server.close(resolve));
    if (!KEEP) {
      await sleep(600);
      try {

        await rm(profile, { recursive: true, force: true });
      } catch (err) {
        console.log(`提示：profile 清理失败（可忽略）: ${err && err.code ? err.code : err}`);
      }
    }
  }
  // 显式退出，避免 WebSocket / 定时器拽住事件循环（与 verify 同因由）。
  process.exit(process.exitCode || 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});