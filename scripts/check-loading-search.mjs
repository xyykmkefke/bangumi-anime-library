// 加载期搜索：全库数据未就绪时，搜索不能假报「没有找到」，就绪后需按当前词自动出结果。
// 独立于 verify 的原因：本项依赖干净的初始页面状态（无 SW、无残留偏好），
// 而 verify 跑到中段时页面状态已被上百个用例改变，插入时序类断言不可靠。
// 用法：node scripts/check-loading-search.mjs
// 退出码 0 = 通过；1 = 有失败项

import { rm } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { profileDir, disposeProfile } from './profile-dir.mjs';
import { assertFlags, envChromePath } from './args.mjs';
import { startStaticServer } from './static-server.mjs';
import { acquireBrowserLock } from './browser-lock.mjs';

assertFlags({});
const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 8794;
const CDP_PORT = 9342;
const DELAY_MS = 8000;

const BROWSERS = [
  envChromePath(),
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
].filter(Boolean);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const serverState = { delayMs: 0 };

async function getDebugPage() {
  for (let i = 0; i < 100; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json`);
      const list = await res.json();
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch {}
    await sleep(200);
  }
  throw new Error('未找到 CDP 页面');
}

function createCdp(ws) {
  let seq = 0;
  const pending = new Map();
  const TIMEOUT = 30000;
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
      pending.set(id, { resolve, reject, timer });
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

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`);
}

// 挑一个「只在全库出现」的条目：首屏搜不到，全库就绪后才能命中
function pickSample() {
  const readArr = (file) => {
    const src = readFileSync(path.join(ROOT, 'data', file), 'utf8');
    const m = src.match(/window\.ANIME_DATA\s*=\s*(\[[\s\S]*\]);/);
    return JSON.parse(m[1]);
  };
  const full = readArr('anime-data.js');
  const lite = readArr('anime-lite.js');
  const liteIds = new Set(lite.map((x) => String(x.i)));
  for (const item of full) {
    if (!item.n || liteIds.has(String(item.i)) || item.n.length < 6) continue;
    const kw = item.n.slice(0, 4);
    if (full.filter((x) => (x.n || '').includes(kw)).length !== 1) continue;
    if (lite.some((x) => (x.n || '').includes(kw))) continue;
    return { kw, name: item.n, id: item.i };
  }
  return null;
}

async function main() {
  const browser = BROWSERS.find((p) => existsSync(p));
  if (!browser) throw new Error('未找到 Edge/Chrome');
  const sample = pickSample();
  if (!sample) throw new Error('无法选出「仅全库存在」的样本条目');

  console.log(`样本：「${sample.name}」  关键词「${sample.kw}」  (id ${sample.id})`);
  console.log(`全库数据延迟 ${DELAY_MS}ms 后返回\n`);

  const profile = profileDir('loading-search');
  await rm(profile, { recursive: true, force: true });
  const server = await startStaticServer(ROOT, PORT, {
    before: (reqUrl, res) => {
      if (reqUrl.pathname !== '/__delay') return false;
      serverState.delayMs = Math.min(Number(reqUrl.searchParams.get('ms') || 0), 20000);
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(String(serverState.delayMs));
      return true;
    },
    delay: async (pathname) => {
      if (/anime-data\.js$/.test(pathname) && serverState.delayMs > 0) {
        await new Promise((r) => setTimeout(r, serverState.delayMs));
      }
    },
  });
  let child = null;
  let ws = null;

  try {
    await acquireBrowserLock({ label: 'check-loading-search' });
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

    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });

    await fetch(`http://127.0.0.1:${PORT}/__delay?ms=${DELAY_MS}`);
    // 纸色改版默认落地在「本季番组表」（搜索栏隐藏），直接进入「全库检索」窗口测加载期搜索
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/?ls=1#tab=all` });

    let liteRows = 0;
    for (let i = 0; i < 120; i += 1) {
      const r = await cdp.evaluate(
        "location.search.includes('ls=1') ? document.querySelectorAll('#grid .row').length : -1",
      ).catch(() => -1);
      if (r > 0) { liteRows = r; break; }
      await sleep(100);
    }
    check('首屏在加载期已可浏览（lite 已渲染）', liteRows > 0, `${liteRows} 条`);

    const notReadyYet = await cdp.evaluate('window.__FULL_DATA_READY !== true');
    check('此刻全库尚未就绪（成功制造加载窗口）', notReadyYet === true);

    const loadingNote = await cdp.evaluate(`(async () => {
      const sw = document.getElementById('search');
      sw.value = ${JSON.stringify(sample.kw)};
      sw.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 320));
      const empty = document.getElementById('empty');
      const txt = empty && !empty.hidden ? empty.textContent : '';
      return JSON.stringify({
        ready: window.__FULL_DATA_READY === true,
        rows: document.querySelectorAll('#grid .row').length,
        q: sw.value,
        emptyHidden: empty ? empty.hidden : null,
        text: txt.slice(0, 60),
      });
    })()`);
    const loadingState = JSON.parse(loadingNote);

    check(
      '加载期搜索仍在加载窗口内（未提前就绪）',
      loadingState.ready === false,
      loadingNote,
    );
    check(
      '加载期搜索不显示「没有找到」这类否定结论',
      !/没有找到|未找到/.test(loadingState.text),
      loadingState.text || '(空状态未显示)',
    );
    check(
      '加载期搜索给出「正在加载」类提示',
      /正在加载/.test(loadingState.text),
      loadingState.text || '(无提示)',
    );
    check(
      '加载期的搜索词被保留在输入框',
      loadingState.q === sample.kw,
      `q=${JSON.stringify(loadingState.q)}`,
    );

    let readyNote = '';
    let readyOk = false;
    for (let i = 0; i < 200; i += 1) {
      readyNote = await cdp.evaluate(`(() => {
        if (window.__FULL_DATA_READY !== true) return 'not-ready';
        const rowEls = [...document.querySelectorAll('#grid .row')];
        const titles = rowEls.map((r) => { const n = r.querySelector('.row-title'); return n ? n.textContent : ''; });
        // 命中按条目 id 判定而不是标题字面包含 sample.kw：kw 取自日文原名 item.n 的前 4 字，
        // 而列表标题优先显示中文译名（如「第20回…」的 cn 是「第二十届…」），两者字面不同
        // 但搜索同时匹配 n 与 cn，结果本来就是正确的那 1 条。
        const ids = rowEls.map((r) => String(r.dataset.id || ''));
        return JSON.stringify({
          total: (window.ANIME_DATA || []).length,
          q: document.getElementById('search').value,
          rows: titles.length,
          sampleId: ${JSON.stringify(String(sample.id))},
          hit: ids.includes(${JSON.stringify(String(sample.id))}),
        });
      })()`);
      if (readyNote !== 'not-ready') {
        const st = JSON.parse(readyNote);
        readyOk = st.hit && st.rows > 0 && st.q === sample.kw;
        break;
      }
      await sleep(150);
    }
    check('全库就绪后按当前关键词自动出结果（无需重搜）', readyOk, readyNote);

    const finalRows = await cdp.evaluate("document.querySelectorAll('#grid .row').length");
    check('就绪后结果数量已收敛到关键词命中数', finalRows >= 1 && finalRows < liteRows, `${finalRows} 条`);

    const failed = results.filter((r) => !r.ok);
    console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
    process.exitCode = failed.length ? 1 : 0;
  } finally {
    try { ws?.close(); } catch {}
    server.close();
    await disposeProfile(profile, child);
  }
}

main().catch((e) => {
  console.error('检查失败:', e.message);
  process.exitCode = 1;
});
