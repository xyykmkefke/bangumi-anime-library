// 线上真实冷启动验证：全新 profile、无缓存，量首屏可交互与全库补齐。
// 与 scripts/verify.mjs 用同一套取页方式：固定调试端口 + HTTP 轮询 /json，
// 不用 DevToolsActivePort 文件（写盘时机不稳定，曾让脚本卡死 5 分钟无输出）。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { profileDir } from './profile-dir.mjs';
import { assertFlags, envChromePath } from './args.mjs';
import { acquireBrowserLock } from './browser-lock.mjs';


// 这个工具不接受任何开关：拼错的参数会被直接拒绝（见 scripts/args.mjs）
assertFlags({});
const TARGET = 'https://xyykmkefke.github.io/bangumi-anime-library/?debug=1';
const PORT = 9611;
// 线上页面必须就是仓库当前版本：版本只在发版时变，若 Pages 发布滞后，
// 冷启动测到的其实是旧部署——原先 ver 只判非空，这种情况照样绿。
// ?debug=1：探针与全库就绪标记现在只在 ?debug=1 或本机挂载（见 index.html 的 PROBE_ON），
// 不显式打开的话线上这两个标记都不存在，下面量到的「全库条数」会恒为 0。
const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

// CHROME_PATH 必须排第一：用户显式指定了浏览器就不能被 Edge 抢先选中
// （args.mjs 的 envChromePath 注释里就是「我明明指定了 Chrome，跑的是 Edge」这个坑）。
const candidates = [
  envChromePath() || '',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean);
const exe = candidates.find((p) => { try { return fs.existsSync(p); } catch { return false; } });
if (!exe) { console.error('未找到 Edge/Chromium'); process.exit(1); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const profile = profileDir('cold-' + process.pid + '-' + Date.now());

// 与其余 9 个浏览器验收脚本共用跨仓互斥锁：避免多条自动化同时起 headless 浏览器，
// 表现为 CDP 随机超时（同一份代码几次跑挂在互不相关的步骤上）。
await acquireBrowserLock({ label: 'cold-start' });

const child = spawn(exe, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--disable-extensions',
  '--no-default-browser-check', '--window-size=1440,1100',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
  TARGET,
], { stdio: 'ignore' });

async function getPage() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json`);
      const pages = await res.json();
      // 必须命中目标站：原先找不到就降级成「任意 page」，上一轮残留的 Edge
      // 或空白页都会被当成被测页面，量出 0ms/0 张还照常出结论。
      const p = pages.find((t) => t.type === 'page' && String(t.url).startsWith('https://xyykmkefke.github.io/')
        && t.webSocketDebuggerUrl);
      if (p) return p;
    } catch {}
    await sleep(250);
  }
  throw new Error('未找到目标页面（调试端口上只有非目标页）');
}

const page = await getPage();
const ws = new WebSocket(page.webSocketDebuggerUrl);
let seq = 0;
const pending = new Map();
// Network 事件只在连接后开始收集：用来确认全库确实从 CDN 拿到，而不是同源兜底
const events = [];
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  else if (m.method) events.push(m);
};
const send = (method, params = {}) => new Promise((res, rej) => {
  const id = ++seq;
  const timer = setTimeout(() => { pending.delete(id); rej(new Error('CDP 超时 ' + method)); }, 20000);
  pending.set(id, (m) => { clearTimeout(timer); res(m); });
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  return r.result && r.result.result ? r.result.result.value : null;
};

await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
await send('Page.enable');
await send('Runtime.enable');
await send('Network.enable');

const t0 = Date.now();
let ready = 0;
let cards = 0;
let ver = '';
for (let i = 0; i < 300; i += 1) {
  cards = (await evaluate('document.querySelectorAll(".card").length')) || 0;
  if (cards > 0) { ready = Date.now() - t0; break; }
  ver = (await evaluate('(document.querySelector("meta[name=version]")||{}).content || ""')) || ver;
  await sleep(100);
}
ver = (await evaluate('(document.querySelector("meta[name=version]")||{}).content || ""')) || ver;

let full = false;
for (let i = 0; i < 400; i += 1) {
  full = await evaluate('window.__FULL_DATA_READY === true');
  if (full) break;
  await sleep(100);
}
const elapsed = Date.now() - t0;
const total = (await evaluate('window.__searchProbe ? window.__searchProbe.data().length : 0')) || 0;
const metaCount = Number(await evaluate('(window.ANIME_META || {}).count')) || 0;

// 全库到底来自哪里：jsDelivr（正常）还是同源 data/anime-data.js（两个 CDN 都挂了）。
// __FULL_DATA_READY 两条路径都会置真，只看它会把「本站兜底」当成线上 CDN 成功。
// 合并两个来源：Network.responseReceived（200）与 performance resource
// （SW 接管后页面侧也能看到脚本 URL）。
await sleep(400);
const netUrls = events
  .filter((m) => m.method === 'Network.responseReceived' && m.params.response
    && m.params.response.status === 200 && String(m.params.response.url).indexOf('anime-data.js') >= 0)
  .map((m) => m.params.response.url);
const perfUrls = JSON.parse((await evaluate(
  'JSON.stringify(performance.getEntriesByType("resource").map(function(r){return r.name;}).filter(function(n){return n.indexOf("anime-data.js")>=0;}))',
)) || '[]');
const dataUrls = [...new Set(netUrls.concat(perfUrls))];
const hostOf = (u) => { try { return new URL(u).hostname; } catch { return ''; } };
const isCdnHost = (h) => /(^|\.)jsdelivr\.net$/.test(h);
const cdnHosts = dataUrls.map(hostOf).filter(isCdnHost);
const otherHosts = dataUrls.map(hostOf).filter((h) => !isCdnHost(h));
const srcOk = cdnHosts.length > 0 && otherHosts.length === 0;
const srcText = dataUrls.length
  ? [...new Set(dataUrls.map((u) => hostOf(u) || u))].join(', ')
  : '未捕获到 anime-data.js 请求';

// SW 缓存必须轮询等待：注册发生在 load 之后，install 里的 caches.open + addAll
// 还要几百毫秒到一两秒。原先这里只读一次，数据加载快的时候（CDN 命中）会在
// SW 装好之前就读完，于是健康站点被判成「未取到」——连续三次复现。
// 这是在报一个假阴性，而这条信息正是用来确认「离线壳装上了没有」的。
let swv = '';
let swState = '';
let loadInfo = '';
for (let i = 0; i < 75; i += 1) {
  const probe = (await evaluate(`(async () => {
    let reg = 'none';
    try {
      const r = await navigator.serviceWorker.getRegistration();
      reg = r ? (r.active ? 'active' : r.installing ? 'installing' : r.waiting ? 'waiting' : 'registered') : 'none';
    } catch (e) { reg = 'err'; }
    let keys = [];
    try { keys = await caches.keys(); } catch (e) { keys = []; }
    // 注册挂在 load 事件上：慢网下 load 可能十几秒才完成，此时「没缓存」是正常的，
    // 把 readyState / loadEventEnd 一起报出来，读的人才知道该等还是该查。
    const nav = (performance.getEntriesByType('navigation') || [])[0] || {};
    return JSON.stringify({
      reg,
      keys: keys.filter((k) => k.indexOf('yuc-anime-shell') === 0),
      ready: document.readyState,
      loadEnd: nav.loadEventEnd ? Math.round(nav.loadEventEnd) : 0,
    });
  })()`)) || '{}';
  const parsed = JSON.parse(probe);
  swState = parsed.reg || '';
  loadInfo = parsed.ready + (parsed.loadEnd ? ' / load ' + parsed.loadEnd + 'ms' : ' / load 未完成');
  swv = (parsed.keys || []).join(',');
  if (swv) break;
  await sleep(200);
}

console.log('===== 线上冷启动 =====');
console.log(`首屏卡片可交互 : ${ready}ms`);
console.log(`全库补齐完成   : ${full ? elapsed + 'ms' : '未就绪（超时）'}`);
console.log(`首屏卡片数     : ${cards}`);
console.log(`全库条目数     : ${total}${metaCount ? ' / META.count ' + metaCount : ''}`);
console.log(`全库来源       : ${srcText}${srcOk ? '' : ' ✗ 期望 jsdelivr'}`);
console.log(`页面版本       : ${ver || '(未取到)'}${ver === PKG_VERSION ? '' : ' ✗ 期望 ' + PKG_VERSION}`);
console.log(`SW 缓存        : ${swv || '✗ 15 秒内未出现（注册状态 ' + (swState || '未知') + '，' + (loadInfo || '加载状态未知') + '）'}`);

try { await send('Browser.close'); } catch {}

// 进程清理：按 profile 目录名兜底（pid 可能已退出，/T 展开不到子树）。
// 进程名必须取自实际可执行文件名：原先写死 msedge.exe，CHROME_PATH 指向
// chrome.exe 时一个也杀不到，rmSync 又因占用失败被静默吞掉，profile 留盘。
if (process.platform === 'win32') {
  const tag = path.basename(profile);
  const procName = path.basename(exe);
  const { spawnSync } = await import('node:child_process');
  try {
    spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      `Get-CimInstance Win32_Process -Filter "Name='${procName}'" | Where-Object { $_.CommandLine -like '*${tag}*' } | ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop } catch {} }`,
    ], { stdio: 'ignore' });
  } catch {}
}
try { child.kill(); } catch {}
// Windows 句柄释放有延迟：删不掉要重试，不能把「没删掉」静默当成功（profile 几十 MB）
for (let i = 0; i < 6; i += 1) {
  try { fs.rmSync(profile, { recursive: true, force: true }); break; }
  catch { await sleep(150); }
}

// 把上面打印出来的结论变成退出码：这个脚本的意义是确认「线上冷启动健康」，
// 而无条件 exit(0) 让所有 ✗ 只停在屏幕上——未就绪超时、首屏 0 张、全库 0 条、
// 版本没取到、SW 15 秒没装上，人工和 CI 都拿不到失败信号
// （TARGET 换成空页实测：五项全 ✗ 仍退出 0）。
const totalOk = metaCount > 0 ? total === metaCount : total > 0;
const verOk = !!ver && ver === PKG_VERSION;
const healthy = cards > 0 && full === true && totalOk && verOk && !!swv && srcOk;
if (!healthy) {
  const why = [
    cards > 0 ? '' : '首屏卡片为 0',
    full === true ? '' : '全库未就绪',
    totalOk ? '' : `全库条目数 ${total} ≠ META.count ${metaCount || '(未取到)'}`,
    verOk ? '' : `页面版本 ${ver || '(未取到)'} ≠ 仓库 ${PKG_VERSION}`,
    swv ? '' : 'SW 缓存未出现',
    srcOk ? '' : `全库来源不是 CDN（${srcText}）`,
  ].filter(Boolean).join('；');
  console.error('冷启动检查未通过：' + why);
}
process.exit(healthy ? 0 : 1);
