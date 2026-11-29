// 视图一致性检查：同一份清单在网格 / 列表 / 看板 / 日历 / 分组五种呈现下，
// 都应当渲染出可点的卡片、都能打开对应条目的详情，且不抛异常。
//
// 为什么单独成一个脚本而不是塞进 verify：医生（check-release）按 verify 里的
// check( 调用数对账文档，往里加断言要同步改三份文档；这类「多组合矩阵」更适合
// 独立跑（与 perf / check-loading 同一处理方式）。
//
// 用法：npm run views
// 退出码：0 全部通过；1 有视图不达标

import http from 'node:http';
import { readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { assertFlags, envChromePath } from './args.mjs';


// 这个工具不接受任何开关：拼错的参数会被直接拒绝（见 scripts/args.mjs）
assertFlags({});
const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 8804;
const CDP_PORT = 9350;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const BROWSER = [
  envChromePath(),
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean).find((p) => existsSync(p));

const VIEWS = [
  { name: '全部 · 网格', tab: 0, view: 'grid', group: '' },
  { name: '全部 · 列表', tab: 0, view: 'list', group: '' },
  { name: '全部 · 日历', tab: 0, view: 'calendar', group: '' },
  { name: '我的 · 网格', tab: 1, view: 'grid', group: '' },
  { name: '我的 · 列表', tab: 1, view: 'list', group: '' },
  { name: '我的 · 看板', tab: 1, view: 'board', group: '' },
  { name: '我的 · 分组/首播', tab: 1, view: 'grid', group: 'air' },
  { name: '我的 · 分组/加入', tab: 1, view: 'grid', group: 'added' },
  { name: '我的 · 分组/状态', tab: 1, view: 'grid', group: 'status' },
];

function startServer() {
  const server = http.createServer(async (req, res) => {
    try {
      let pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      if (pathname === '/') pathname = '/index.html';
      const file = path.join(ROOT, pathname);
      const rel = path.relative(ROOT, file);
      if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('forbidden');
      const data = await readFile(file);
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      res.end(data);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

async function getDebugPage() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json`);
      const pages = await res.json();
      const page = pages.find((t) => t.type === 'page');
      if (page && page.webSocketDebuggerUrl) return page;
    } catch {}
    await sleep(250);
  }
  throw new Error('无法连接浏览器调试端口');
}

function createCdp(ws) {
  let seq = 0;
  const pending = new Map();
  const events = [];
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.resolve(msg);
    } else if (msg.method) {
      events.push(msg);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP ${method} 超时`));
      }, 30000);
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result && r.result.exceptionDetails) {
      throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 200));
    }
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  return { send, evaluate, events };
}

async function waitReady(cdp, tries = 120) {
  for (let i = 0; i < tries; i += 1) {
    try {
      if (await cdp.evaluate('window.__FULL_DATA_READY === true')) return true;
    } catch {}
    await sleep(250);
  }
  return false;
}

// 在页面里切到目标视图并核对：条目数、可点链接数、详情能否打开且 id 对得上
const PROBE = (v) => [
  '(async function(){',
  '  var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };',
  '  document.querySelectorAll(".tab")[' + v.tab + '].click();',
  '  await wait(250);',
  '  var sel = document.getElementById("viewSelect");',
  '  sel.value = "' + v.view + '";',
  '  sel.dispatchEvent(new Event("change", { bubbles: true }));',
  '  await wait(250);',
  '  var groupSel = document.getElementById("groupBy");',
  '  if (' + (v.group ? 'true' : 'false') + ' && groupSel) {',
  '    groupSel.value = "' + v.group + '";',
  '    groupSel.dispatchEvent(new Event("change", { bubbles: true }));',
  '    await wait(300);',
  '  }',
  '  var isCal = "' + v.view + '" === "calendar";',
  '  var cards = [].slice.call(document.querySelectorAll("#grid .card"));',
  '  var links = document.querySelectorAll("#grid .card-link").length;',
  '  var calItems = document.querySelectorAll("#grid .cal-item").length;',
  '  var first = isCal ? document.querySelector("#grid .cal-item") : cards[0];',
  '  var openOk = null;',
  '  if (first) {',
  '    var id = first.dataset.id || ((first.closest("[data-id]") || {}).dataset || {}).id || null;',
  '    first.click();',
  '    await wait(500);',
  '    var modalOpen = !document.getElementById("modal").hidden;',
  '    var href = document.getElementById("detailLink").getAttribute("href") || "";',
  '    openOk = modalOpen && (!id || String(href).split("/").pop() === String(id));',
  '    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));',
  '    await wait(200);',
  '  }',
  '  return JSON.stringify({',
  '    rendered: isCal ? calItems : cards.length,',
  '    links: isCal ? calItems : links,',
  '    openOk: openOk,',
  '    emptyShown: !document.getElementById("empty").hidden,',
  '  });',
  '})()',
].join('\n');

async function main() {
  if (!BROWSER) throw new Error('未找到 Edge/Chrome（可用 CHROME_PATH 指定）');
  const browser = BROWSER;
  const profile = path.join(os.tmpdir(), 'anime-views-profile');
  await rm(profile, { recursive: true, force: true });
  const server = await startServer();
  let child = null;
  let ws = null;
  const results = [];

  try {
    child = spawn(browser, [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${profile}`,
      '--window-size=1440,1000',
      'about:blank',
    ], { stdio: 'ignore' });

    const page = await getDebugPage();
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    const cdp = createCdp(ws);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    await cdp.evaluate(`location.href = 'http://127.0.0.1:${PORT}/'`);
    await sleep(1200);
    if (!await waitReady(cdp)) throw new Error('页面未就绪（__FULL_DATA_READY 未置位）');

    // 种 3 条我的番剧，覆盖三种状态，让看板/分组有内容
    const seeded = await cdp.evaluate([
      '(function(){',
      '  var d = (window.ANIME_DATA || []).filter(function (x) { return (Number(x.e) || 0) > 4; }).slice(0, 3);',
      '  var map = {};',
      '  d.forEach(function (x, i) {',
      '    map[String(x.i)] = { s: ["want","doing","done"][i], t: Date.now() - i * 86400000, ep: i, u: Date.now() };',
      '  });',
      "  localStorage.setItem('yuc_my_anime_v1', JSON.stringify(map));",
      "  localStorage.setItem('yuc_deleted_v1', '{}');",
      '  return Object.keys(map).length;',
      '})()',
    ].join('\n'));
    if (seeded !== 3) throw new Error('种子数据写入失败（' + seeded + '）');

    for (const v of VIEWS) {
      await cdp.send('Page.reload');
      await sleep(1000);
      if (!await waitReady(cdp)) throw new Error(`切到「${v.name}」前页面未就绪`);
      let info = null;
      try {
        info = JSON.parse(await cdp.evaluate(PROBE(v)));
      } catch (e) {
        results.push({ name: v.name, ok: false, detail: '探测失败 ' + e.message.slice(0, 80) });
        continue;
      }
      const ok = info.rendered > 0 && info.links > 0 && info.openOk === true && info.emptyShown === false;
      results.push({
        name: v.name,
        ok,
        detail: `条目 ${info.rendered} / 可点 ${info.links} / 详情 ${info.openOk} / 空态 ${info.emptyShown}`,
      });
    }

    const jsErrors = cdp.events.filter((e) => e.method === 'Runtime.exceptionThrown');
    results.push({ name: '无 JS 异常', ok: jsErrors.length === 0, detail: String(jsErrors.length) });
  } finally {
    try { ws && ws.close(); } catch {}
    if (child) {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      } else {
        try { child.kill('SIGKILL'); } catch {}
      }
    }
    server.close();
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }

  console.log('视图一致性检查');
  for (const r of results) {
    console.log(`  ${r.ok ? '✓' : '✗'} ${r.name}${r.detail ? ' → ' + r.detail : ''}`);
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error('检查异常：' + err.message);
  process.exitCode = 1;
});