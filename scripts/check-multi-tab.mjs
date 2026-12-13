// 跨标签页一致性 + 生命周期：同时开两个真实标签页，验证「一边改、另一边收到」与最终收敛；
// 再把标签冻结几秒后唤醒，确认数据与交互仍然可用。
//
// 用法：npm run multi-tab
// 退出码：0 全部通过；1 有不一致或出现 JS 异常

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
const PORT = 8813;
const CDP_PORT = 9359;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  const profile = profileDir('multitab');
  await rm(profile, { recursive: true, force: true });
  const server = await startStaticServer(ROOT, PORT);
  let child = null;
  let a = null;
  let b = null;

  try {
    await acquireBrowserLock({ label: 'check-multi-tab' });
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

    const seed = `(function () {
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

    // 新版全库检索为只读行：先切到「全库检索」，点开未收藏条目，在节目单里按「加入我的番剧」
    const added = await a.evaluate(`(async function () {
      var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
      document.querySelector('.navitem[data-tab="all"]').click();
      await wait(250);
      var map = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
      var row = [].slice.call(document.querySelectorAll('#grid .row')).find(function (r) {
        return r.dataset.id && !map[r.dataset.id];
      });
      if (!row) return 'no-row';
      var id = row.dataset.id;
      var link = row.querySelector('.row-link');
      if (!link) return 'no-link';
      link.click();
      await wait(250);
      var toggle = document.getElementById('detailToggle');
      if (!toggle) return 'no-detailToggle';
      toggle.click();
      await wait(200);
      var closeBtn = document.getElementById('modalClose');
      if (closeBtn) closeBtn.click();
      var saved = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
      return saved[id] ? id : 'not-added';
    })()`);
    const targetId = /^\d+$/.test(String(added)) ? String(added) : '';
    record(Boolean(targetId), 'A 加入后本页写入成功', String(added));

    let mineInB = -1;
    for (let i = 0; i < 24; i += 1) {
      mineInB = Number(await b.evaluate("document.getElementById('mineCount').textContent"));
      if (mineInB === 4) break;
      await sleep(250);
    }
    record(mineInB === 4, 'B 的界面跟随 A 的新增（真实 storage 事件 + 重渲染）', String(mineInB));

    if (targetId) {
      await b.evaluate(`(function () {
        var map = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
        if (!map['${targetId}']) return 'missing';
        map['${targetId}'] = { s: 'done', t: map['${targetId}'].t, ep: 1, u: Date.now() };
        localStorage.setItem('yuc_my_anime_v1', JSON.stringify(map));
        return 'written';
      })()`);
    }
    // 读 A「我的番剧」里渲染出的「看完」分组计数（种子 3 条都是 want，只有合并进 B 的改动才会变成 1）
    let doneInA = 'none';
    for (let i = 0; i < 24; i += 1) {
      doneInA = await a.evaluate(`(async function () {
        document.querySelector('.navitem[data-tab="mine"]').click();
        await new Promise(function (r) { setTimeout(r, 120); });
        var n = document.querySelector('#grid section.mgroup[data-status="done"] .col-head .n');
        return n ? n.textContent.trim() : 'none';
      })()`);
      if (doneInA === '1') break;
      await sleep(250);
    }
    record(doneInA === '1', 'A 的界面跟随 B 的状态修改（真实 storage 事件 + 重渲染）', doneInA);

    const mapA1 = await a.evaluate("localStorage.getItem('yuc_my_anime_v1')");
    const mapB1 = await b.evaluate("localStorage.getItem('yuc_my_anime_v1')");
    await sleep(1500);
    const mapA2 = await a.evaluate("localStorage.getItem('yuc_my_anime_v1')");
    const mapB2 = await b.evaluate("localStorage.getItem('yuc_my_anime_v1')");
    record(mapA1 === mapB1 && mapA2 === mapB2 && mapA1 === mapA2,
      '两页清单收敛且稳定（无回写抖动）',
      `items=${Object.keys(JSON.parse(mapA1 || '{}')).length} stable=${mapA1 === mapA2}`);

    const beforeFreeze = await a.evaluate(`JSON.stringify({
      ready: window.__FULL_DATA_READY === true,
      rows: document.querySelectorAll('#grid .row').length
    })`);
    await a.send('Page.setWebLifecycleState', { state: 'frozen' });
    await sleep(2500);
    await a.send('Page.setWebLifecycleState', { state: 'active' });
    await sleep(600);
    const afterFreeze = await a.evaluate(`JSON.stringify({
      ready: window.__FULL_DATA_READY === true,
      rows: document.querySelectorAll('#grid .row').length
    })`);
    record(beforeFreeze === afterFreeze && JSON.parse(afterFreeze).ready === true,
      '冻结 2.5s 再唤醒后数据与列表保持', `${beforeFreeze} → ${afterFreeze}`);

    const afterFreezeInteraction = await a.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const link = document.querySelector('#grid .row-link');
      if (!link) return 'no-row';
      link.click();
      await wait(400);
      const open = !document.getElementById('program').hidden;
      const closeBtn = document.getElementById('modalClose');
      if (closeBtn) closeBtn.click();
      return open ? 'open' : 'closed';
    })()`);
    record(afterFreezeInteraction === 'open', '冻结唤醒后节目单仍可打开', afterFreezeInteraction);

    const jsErrors = [...a.events, ...b.events].filter((e) => e.method === 'Runtime.exceptionThrown');
    record(jsErrors.length === 0, '无 JS 异常', String(jsErrors.length));
  } finally {
    try { a && await a.send('Page.close'); } catch {}
    try { b && await b.send('Page.close'); } catch {}
    server.close();
    await disposeProfile(profile, child);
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
