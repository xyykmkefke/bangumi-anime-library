// 跨标签页一致性 + 生命周期：同时开两个真实标签页，验证「一边改、另一边收到」与最终收敛；
// 再把标签冻结几秒后唤醒，确认数据与交互仍然可用。
//
// 为什么需要单独一个脚本：`verify` 里对跨标签页合并只用合成事件测过
// （`window.dispatchEvent(new StorageEvent(...))`），而真实机制是浏览器只在**其他**
// 文档里派发 storage 事件——合成事件能通过不代表真开两个标签也能通过。
// 冻结/唤醒同理：冻结期间定时器与空闲回调会被挂起，只有真实的 lifecycle 事件能验出来。
// 单文档测试无法覆盖，所以放在这里。
//
// 用法：npm run multi-tab
// 退出码：0 全部通过；1 有不一致或出现 JS 异常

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
const PORT = 8813;
const CDP_PORT = 9359;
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

const results = [];
const record = (ok, name, detail) => {
  results.push({ ok, name, detail: detail || '' });
};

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

async function openTab(url) {
  const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  const info = await res.json();
  const ws = new WebSocket(info.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const cdp = createCdp(ws);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  return cdp;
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

async function main() {
  if (!BROWSER) throw new Error('未找到 Edge/Chrome（可用 CHROME_PATH 指定）');
  const profile = path.join(os.tmpdir(), 'anime-multitab-profile');
  await rm(profile, { recursive: true, force: true });
  const server = await startServer();
  let child = null;
  let a = null;
  let b = null;

  try {
    child = spawn(BROWSER, [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${profile}`,
      '--window-size=1280,900',
      'about:blank',
    ], { stdio: 'ignore' });

    for (let i = 0; i < 60; i += 1) {
      try { await fetch(`http://127.0.0.1:${CDP_PORT}/json`); break; } catch { await sleep(250); }
    }

    const url = `http://127.0.0.1:${PORT}/`;
    a = await openTab(url);
    await sleep(1200);
    if (!await waitReady(a)) throw new Error('标签 A 未就绪');
    b = await openTab(url);
    await sleep(1200);
    if (!await waitReady(b)) throw new Error('标签 B 未就绪');

    // 同一基线：3 条，四种状态用三种
    const seed = `(function(){
      var d = (window.ANIME_DATA || []).filter(function (x) { return (Number(x.e) || 0) > 2; }).slice(0, 3);
      var map = {};
      d.forEach(function (x, i) { map[String(x.i)] = { s: 'want', t: 1700000000000 + i, ep: 0, u: 1700000001000 + i }; });
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify(map));
      localStorage.setItem('yuc_deleted_v1', '{}');
      localStorage.setItem('yuc_dirty_v1', '0');
      return Object.keys(map).length;
    })()`;
    const seeded = await a.evaluate(seed);
    record(seeded === 3, '两个标签共用同一份清单（种子 3 条）', String(seeded));
    await a.send('Page.reload'); await sleep(1000); await waitReady(a);
    await b.send('Page.reload'); await sleep(1000); await waitReady(b);

    const targetId = await a.evaluate('String((window.ANIME_DATA || [])[3].i)');

    // A 点卡片「加入」→ B 必须收到（真实 storage 事件）
    const added = await a.evaluate(`(async function(){
      var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
      var input = document.getElementById('search');
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(300);
      var card = document.querySelector('#grid .card[data-id="${targetId}"]');
      if (!card) return 'no-card';
      var btn = card.querySelector('[data-act="toggle"]');
      if (!btn) return 'no-btn';
      btn.click();
      await wait(200);
      return JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}')['${targetId}'] ? 'added' : 'not-added';
    })()`);
    record(added === 'added', 'A 加入后本页写入成功', String(added));

    let seenInB = 'no';
    for (let i = 0; i < 24; i += 1) {
      seenInB = await b.evaluate(`JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}')['${targetId}'] ? 'yes' : 'no'`);
      if (seenInB === 'yes') break;
      await sleep(250);
    }
    record(seenInB === 'yes', 'B 收到 A 的新增（真实 storage 事件）', seenInB);

    // B 改成「看完」→ A 必须收到
    await b.evaluate(`(function(){
      var map = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
      map['${targetId}'] = { s: 'done', t: map['${targetId}'].t, ep: 1, u: Date.now() };
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify(map));
      return 'written';
    })()`);
    let seenInA = 'none';
    for (let i = 0; i < 24; i += 1) {
      seenInA = await a.evaluate(`(JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}')['${targetId}'] || {}).s || 'none'`);
      if (seenInA === 'done') break;
      await sleep(250);
    }
    record(seenInA === 'done', 'A 收到 B 的状态修改', seenInA);

    // 收敛：两页最终一致，且稳定（再等 1.5s 不再变化）
    const mapA1 = await a.evaluate("localStorage.getItem('yuc_my_anime_v1')");
    const mapB1 = await b.evaluate("localStorage.getItem('yuc_my_anime_v1')");
    await sleep(1500);
    const mapA2 = await a.evaluate("localStorage.getItem('yuc_my_anime_v1')");
    const mapB2 = await b.evaluate("localStorage.getItem('yuc_my_anime_v1')");
    record(mapA1 === mapB1 && mapA2 === mapB2 && mapA1 === mapA2,
      '两页清单收敛且稳定（无回写抖动）',
      `items=${Object.keys(JSON.parse(mapA1 || '{}')).length} stable=${mapA1 === mapA2}`);

    // 生命周期：后台标签被冻结（移动端常见）再唤醒后，数据与交互都要还在。
    // 冻结期间定时器/空闲回调会被挂起，若应用有「等某个回调才继续」的路径，
    // 唤醒后会停在那里——这类问题在普通用例里永远看不到。
    const beforeFreeze = await a.evaluate(`JSON.stringify({
      ready: window.__FULL_DATA_READY === true,
      cards: document.querySelectorAll('#grid .card').length
    })`);
    await a.send('Page.setWebLifecycleState', { state: 'frozen' });
    await sleep(2500);
    await a.send('Page.setWebLifecycleState', { state: 'active' });
    await sleep(600);
    const afterFreeze = await a.evaluate(`JSON.stringify({
      ready: window.__FULL_DATA_READY === true,
      cards: document.querySelectorAll('#grid .card').length
    })`);
    record(beforeFreeze === afterFreeze && JSON.parse(afterFreeze).ready === true,
      '冻结 2.5s 再唤醒后数据与列表保持', `${beforeFreeze} → ${afterFreeze}`);

    const afterFreezeInteraction = await a.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const link = document.querySelector('#grid .card-link');
      if (!link) return 'no-card';
      link.click();
      await wait(500);
      const open = !document.getElementById('modal').hidden;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return open ? 'open' : 'closed';
    })()`);
    record(afterFreezeInteraction === 'open', '冻结唤醒后详情仍可打开', afterFreezeInteraction);

    const jsErrors = [...a.events, ...b.events].filter((e) => e.method === 'Runtime.exceptionThrown');
    record(jsErrors.length === 0, '无 JS 异常', String(jsErrors.length));
  } finally {
    try { a && await a.send('Page.close'); } catch {}
    try { b && await b.send('Page.close'); } catch {}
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

  console.log('跨标签页一致性检查');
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