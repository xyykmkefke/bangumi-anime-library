// 视图一致性检查：本季番组表（七栏 / 翻版）、我的番剧（四状态分组）、全库检索（默认 / 仅未看 / 仅在看 / 按时间排序）
// 均应渲染出可点条目、都能打开右侧节目单 #program 且 id 对得上，不抛异常。
//
// 为什么单独成一个脚本而不是塞进 verify：doctor（check-release）按 verify 里的
// check( 调用数对账文档，这类多视图矩阵更适合独立跑。
//
// 用法：npm run views
// 退出码：0 全部通过；1 有视图不达标

import { rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { profileDir, disposeProfile } from './profile-dir.mjs';
import { assertFlags, envChromePath } from './args.mjs';
import { startStaticServer } from './static-server.mjs';
import { acquireBrowserLock } from './browser-lock.mjs';

assertFlags({});
const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 8804;
const CDP_PORT = 9350;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const BROWSER = [
  envChromePath(),
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean).find((p) => existsSync(p));

const VIEWS = [
  { name: '本季番组表（默认）', tab: 'season' },
  { name: '本季番组表 · 翻版（上一季）', tab: 'season', pager: 'prevSeason' },
  { name: '我的番剧 · 四状态分组', tab: 'mine', expectGroups: 4, expectTools: true },
  { name: '全库检索 · 默认列表', tab: 'all', expectFilters: true },
  { name: '全库检索 · 仅未看', tab: 'all', toggle: 'unseenBtn' },
  { name: '全库检索 · 仅在看', tab: 'all', toggle: 'watchingBtn' },
  { name: '全库检索 · 按时间排序', tab: 'all', sort: 'date' },
];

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
    const r = await send('Runtime.evaluate', { expression, expressionText: expression, awaitPromise: true, returnByValue: true });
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

const PROBE = (v) => `(async function () {
  var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var tabBtn = document.querySelector('.navitem[data-tab="${v.tab}"]');
  if (!tabBtn) throw new Error('missing tab ${v.tab}');
  tabBtn.click();
  await wait(250);
  var beforeTitle = (document.getElementById('editionTitle') || {}).textContent || '';
  if (${JSON.stringify(v.pager || '')}) {
    var pbtn = document.getElementById(${JSON.stringify(v.pager || '')});
    if (!pbtn) throw new Error('missing pager');
    pbtn.click();
    await wait(250);
  }
  if (${JSON.stringify(v.toggle || '')}) {
    var tbtn = document.getElementById(${JSON.stringify(v.toggle || '')});
    if (!tbtn) throw new Error('missing toggle');
    tbtn.click();
    await wait(250);
  }
  if (${JSON.stringify(v.sort || '')}) {
    var sortEl = document.getElementById('sort');
    sortEl.value = ${JSON.stringify(v.sort || '')};
    sortEl.dispatchEvent(new Event('change', { bubbles: true }));
    await wait(250);
  }
  var isSeason = ${JSON.stringify(v.tab)} === 'season';
  var root = document.getElementById(isSeason ? 'schedule' : 'grid');
  var rows = [].slice.call(root.querySelectorAll('.row'));
  var links = root.querySelectorAll('.row-link').length;
  var cols = isSeason ? root.querySelectorAll('.col[aria-label^="周"]').length : 0;
  var groups = ${JSON.stringify(v.tab)} === 'mine' ? root.querySelectorAll('section.mgroup[data-status]').length : 0;
  var tools = root.querySelectorAll('.row-tools [data-act="toggle"]').length;
  var filtersHidden = document.getElementById('filters').hidden;
  var scheduleHidden = document.getElementById('schedule').hidden;
  var gridHidden = document.getElementById('grid').hidden;
  var editionChanged = ${JSON.stringify(Boolean(v.pager))}
    ? ((document.getElementById('editionTitle') || {}).textContent || '') !== beforeTitle
    : true;

  var openOk = null;
  if (rows[0]) {
    var id = rows[0].dataset.id || null;
    var link = rows[0].querySelector('.row-link');
    (link || rows[0]).click();
    await wait(350);
    var prog = document.getElementById('program');
    var href = (document.getElementById('detailLink') || {}).getAttribute('href') || '';
    openOk = !!prog && !prog.hidden && (!id || String(href).split('/').pop() === String(id));
    var closeBtn = document.getElementById('modalClose');
    if (closeBtn) closeBtn.click();
    await wait(150);
  }
  return JSON.stringify({
    rendered: rows.length,
    links: links,
    cols: cols,
    groups: groups,
    tools: tools,
    filtersHidden: filtersHidden,
    containerOk: isSeason ? (!scheduleHidden && gridHidden) : (scheduleHidden && !gridHidden),
    editionChanged: editionChanged,
    openOk: openOk,
    emptyShown: !document.getElementById('empty').hidden,
  });
})()`;

async function main() {
  if (!BROWSER) throw new Error('未找到 Edge/Chrome（可用 CHROME_PATH 指定）');
  const profile = profileDir('views');
  await rm(profile, { recursive: true, force: true });
  const server = await startStaticServer(ROOT, PORT);
  let child = null;
  let ws = null;
  const results = [];

  try {
    await acquireBrowserLock({ label: 'check-views' });
    child = spawn(BROWSER, [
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

    // 种 4 条我的番剧，覆盖全部四种状态，让我的番剧四组与全库「仅未看/仅在看」都有内容
    const seeded = await cdp.evaluate(`(function () {
      var d = (window.ANIME_DATA || []).filter(function (x) { return (Number(x.e) || 0) > 4; }).slice(0, 4);
      var map = {};
      var st = ['want', 'doing', 'done', 'drop'];
      d.forEach(function (x, i) {
        map[String(x.i)] = { s: st[i], t: Date.now() - i * 86400000, ep: i, u: Date.now() };
      });
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify(map));
      localStorage.setItem('yuc_deleted_v1', '{}');
      return Object.keys(map).length;
    })()`);
    if (seeded !== 4) throw new Error('种子数据写入失败（' + seeded + '）');

    for (const v of VIEWS) {
      await cdp.evaluate(`localStorage.removeItem('yuc_prefs_v1'); location.replace('http://127.0.0.1:${PORT}/')`);
      await sleep(900);
      if (!await waitReady(cdp)) throw new Error(`切到「${v.name}」前页面未就绪`);
      let info = null;
      try {
        info = JSON.parse(await cdp.evaluate(PROBE(v)));
      } catch (e) {
        results.push({ name: v.name, ok: false, detail: '探测失败 ' + e.message.slice(0, 80) });
        continue;
      }
      let ok = info.rendered > 0 && info.links > 0 && info.openOk === true &&
        info.emptyShown === false && info.containerOk === true && info.editionChanged === true;
      if (v.tab === 'season') ok = ok && info.cols === 7 && info.tools === 0;
      if (v.expectGroups) ok = ok && info.groups === v.expectGroups;
      if (v.expectTools) ok = ok && info.tools === info.rendered;
      if (v.expectFilters) ok = ok && info.filtersHidden === false;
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
    server.close();
    await disposeProfile(profile, child);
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
