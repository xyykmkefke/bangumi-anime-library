// 状态不变量检查：用固定种子的随机交互序列驱动新版纸色信息架构页面，每 10 步核对一次状态不变量。
//
// 用法：npm run invariants [-- --seeds=7,42,1234 --steps=60]
// 退出码：0 全部通过；1 有不变量被破坏或出现 JS 异常

import { rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { profileDir, disposeProfile } from './profile-dir.mjs';
import { assertFlags, envChromePath } from './args.mjs';
import { startStaticServer } from './static-server.mjs';
import { acquireBrowserLock } from './browser-lock.mjs';

assertFlags({ prefixes: ['--seeds=', '--steps='] });
const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 8810;
const CDP_PORT = 9356;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const BROWSER = [
  envChromePath(),
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean).find((p) => existsSync(p));

const argOf = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const rawSeeds = argOf('seeds', '7,42,1234');
const rawSteps = argOf('steps', '60');
const badArg = (msg) => {
  console.error('[check-invariants] ' + msg);
  process.exit(2);
};
const seedTokens = rawSeeds.split(',').map((n) => n.trim());
if (!seedTokens.length || seedTokens.some((t) => !/^[0-9]+$/.test(t))) {
  badArg(`--seeds 需要逗号分隔的非负整数：${JSON.stringify(rawSeeds)}`);
}
if (!/^[1-9][0-9]*$/.test(rawSteps.trim())) {
  badArg(`--steps 需要 ≥1 的整数：${JSON.stringify(rawSteps)}`);
}
const SEEDS = seedTokens.map(Number);
const STEPS = Number(rawSteps.trim());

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
  const send = (method, params = {}, timeoutMs = 30000) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP ${method} 超时`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression, timeoutMs) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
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

const RUN = (seed, steps) => `
(async function () {
  let s = ${seed};
  const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = [];
  const problems = [];

  const activeTab = () => {
    const btn = document.querySelector('.navitem[aria-pressed="true"]');
    return btn ? btn.dataset.tab : 'season';
  };

  const invariants = (tag) => {
    const map = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
    const del = JSON.parse(localStorage.getItem('yuc_deleted_v1') || '{}');
    // ① 清单与墓碑不可同时存在
    const overlap = Object.keys(map).filter((k) => del[k]);
    if (overlap.length) problems.push(tag + ' overlap=' + overlap.slice(0, 3).join(','));
    // ② 状态值只能是四种之一
    const badStatus = Object.keys(map).filter((k) => ['want','doing','done','drop'].indexOf(map[k].s) < 0);
    if (badStatus.length) problems.push(tag + ' badStatus=' + badStatus.slice(0, 3).join(','));
    // ③ 时间戳必须是有限数字
    const badTs = Object.keys(map).filter((k) => !isFinite(map[k].t) || !isFinite(map[k].u));
    if (badTs.length) problems.push(tag + ' badTs=' + badTs.slice(0, 3).join(','));
    // ④ 进度不能为负，也不能在总话数已知时超出
    const byId = new Map((window.ANIME_DATA || []).map((x) => [String(x.i), x]));
    const badEp = Object.keys(map).filter((k) => {
      const e = map[k];
      const tot = Number((byId.get(k) || {}).e) || 0;
      const ep = Number(e.ep);
      return !isFinite(ep) || ep < 0 || (tot > 0 && ep > tot);
    });
    if (badEp.length) problems.push(tag + ' badEp=' + badEp.slice(0, 3).join(','));

    // ⑤ 空态守卫：当前激活容器没有任何条目行时，#empty 必须可见
    const tab = activeTab();
    const root = document.getElementById(tab === 'season' ? 'schedule' : 'grid');
    const rows = root ? root.querySelectorAll('.row').length : 0;
    const empty = document.getElementById('empty');
    if (rows === 0 && empty.hidden) problems.push(tag + ' 0 rows on ' + tab + ' but empty hidden');

    // ⑥ 结果栏数字必须与真实渲染条目一致（全库未分页全展时精确相等）
    const more = document.getElementById('loadMore');
    const paged = tab === 'all' && more && !more.hidden;
    const label = Number((document.getElementById('resultCount') || {}).textContent);
    if (!paged && isFinite(label) && label !== rows) {
      problems.push(tag + ' resultCount=' + label + ' 但渲染 ' + rows + ' 条（' + tab + '）');
    }
    if (paged && isFinite(label) && rows > label) {
      problems.push(tag + ' 分页渲染 ' + rows + ' 超出 resultCount=' + label);
    }

    // ⑦ 我的番剧分组：四状态栏头计数之和 === 分组内行之和 === 总渲染行
    if (tab === 'mine') {
      const groupRows = root.querySelectorAll('section.mgroup .row').length;
      const headSum = [...root.querySelectorAll('section.mgroup .col-head .n')].reduce((a, n) => a + Number(n.textContent || 0), 0);
      if (groupRows !== rows || headSum !== rows) {
        problems.push(tag + ' mine分组不一致 rows=' + rows + ' groupRows=' + groupRows + ' headSum=' + headSum);
      }
    }
  };

  const actions = [
    () => {
      const tabs = [...document.querySelectorAll('.navitem[data-tab]')];
      if (!tabs.length) return 'no-tabs';
      pick(tabs).click();
      return 'tab:' + activeTab();
    },
    () => {
      if (activeTab() !== 'season') return 'skip-pager';
      const btn = pick(['prevSeason', 'nextSeason', 'nowSeasonBtn'].map((id) => document.getElementById(id)).filter(Boolean));
      if (!btn || btn.disabled) return 'no-pager';
      btn.click();
      return 'pager:' + btn.id;
    },
    () => {
      if (activeTab() !== 'all') return 'skip-filter';
      const id = pick(['platform', 'region', 'genre', 'sort']);
      const sel = document.getElementById(id);
      if (!sel || !sel.options.length) return 'no-sel';
      const opts = [...sel.options].map((o) => o.value);
      sel.value = pick(opts);
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return 'sel:' + id + '=' + sel.value;
    },
    () => {
      if (activeTab() !== 'all') return 'skip-check';
      const btn = document.getElementById(pick(['unseenBtn', 'watchingBtn', 'onlyMineBtn', 'highScoreBtn', 'hideMineBtn']));
      if (!btn) return 'no-check';
      btn.click();
      return 'check:' + btn.id;
    },
    () => {
      if (activeTab() !== 'mine') return 'skip-bulk';
      const b = document.getElementById('bulkBtn');
      if (!b) return 'no-bulk';
      b.click();
      return 'bulkToggle';
    },
    () => {
      if (activeTab() !== 'mine') return 'skip-select';
      const boxes = [...document.querySelectorAll('#grid .selbox[data-act="select"]')];
      if (!boxes.length) return 'no-selbox';
      pick(boxes).click();
      return 'selectBox';
    },
    () => {
      if (activeTab() !== 'mine') return 'skip-bulk-apply';
      const bar = document.getElementById('bulkBar');
      if (!bar || bar.hidden) return 'no-bulkbar';
      const btn = bar.querySelector('[data-bulk="doing"]');
      if (!btn) return 'no-bulk-apply';
      btn.click();
      return 'bulkApply';
    },
    () => {
      if (activeTab() !== 'mine') return 'skip-ep';
      const btns = [...document.querySelectorAll('#grid .row [data-act="epplus"], #grid .row [data-act="epminus"]')];
      if (!btns.length) return 'no-ep';
      pick(btns).click();
      return 'epButton';
    },
    () => {
      const root = document.getElementById(activeTab() === 'season' ? 'schedule' : 'grid');
      const links = root ? [...root.querySelectorAll('.row-link')] : [];
      if (!links.length) return 'no-links';
      pick(links).click();
      return 'openProgram';
    },
    () => {
      const prog = document.getElementById('program');
      if (!prog || prog.hidden) return 'no-program';
      const btn = document.getElementById('detailToggle');
      if (!btn) return 'no-detailToggle';
      btn.click();
      return 'detailToggle';
    },
    () => {
      const prog = document.getElementById('program');
      if (!prog || prog.hidden) return 'no-program-status';
      const opts = [...document.querySelectorAll('#statusOpts button[data-s]')];
      if (!opts.length) return 'no-statusOpts';
      pick(opts).click();
      return 'detailStatus';
    },
    () => {
      const closeBtn = document.getElementById('modalClose');
      const prog = document.getElementById('program');
      if (prog && !prog.hidden && closeBtn && rnd() < 0.5) {
        closeBtn.click();
        return 'closeProgram';
      }
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return 'escape';
    },
    () => {
      if (activeTab() === 'season') return 'skip-search';
      const input = document.getElementById('search');
      if (!input) return 'no-search';
      input.value = pick(['', 'fate', '第2季', '的', '-剧场版', '2026']);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return 'search:' + input.value;
    },
    () => {
      if (activeTab() !== 'all') return 'skip-more';
      const box = document.getElementById('loadMore');
      const b = document.getElementById('loadMoreBtn');
      if (!b || !box || box.hidden) return 'no-more';
      b.click();
      return 'loadMore';
    },
  ];

  for (let i = 0; i < ${steps}; i += 1) {
    const act = actions[Math.floor(rnd() * actions.length)];
    let name = 'err';
    try { name = act() || 'ok'; } catch (e) { problems.push('action threw: ' + e.message); }
    log.push(i + ':' + name);
    if (log.length > 6) log.shift();
    await wait(120);
    if (i % 10 === 9) invariants('step' + (i + 1));
  }
  invariants('final');
  const closeBtn = document.getElementById('modalClose');
  const prog = document.getElementById('program');
  if (prog && !prog.hidden && closeBtn) closeBtn.click();
  return JSON.stringify({ problems: problems.slice(0, 8), last: log });
})()
`;

async function main() {
  if (!BROWSER) throw new Error('未找到 Edge/Chrome（可用 CHROME_PATH 指定）');
  const profile = profileDir('invariants');
  await rm(profile, { recursive: true, force: true });
  const server = await startStaticServer(ROOT, PORT);
  let child = null;
  let ws = null;
  const results = [];

  try {
    await acquireBrowserLock({ label: 'check-invariants' });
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

    await cdp.evaluate(`(function () {
      var d = (window.ANIME_DATA || []).filter(function (x) { return (Number(x.e) || 0) > 2; }).slice(0, 40);
      var map = {};
      var st = ['want', 'doing', 'done', 'drop'];
      d.forEach(function (x, i) { map[String(x.i)] = { s: st[i % 4], t: 1700000000000 + i, ep: i % 3, u: 1700000001000 + i }; });
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify(map));
      localStorage.setItem('yuc_deleted_v1', '{}');
      return Object.keys(map).length;
    })()`);
    await cdp.send('Page.reload');
    await sleep(1200);
    if (!await waitReady(cdp)) throw new Error('重载后页面未就绪');

    for (const seed of SEEDS) {
      let parsed = { problems: ['未返回结果'], last: [] };
      const runTimeout = STEPS * 120 + 20000;
      try {
        parsed = JSON.parse(await cdp.evaluate(RUN(seed, STEPS), runTimeout));
      } catch (e) {
        parsed = { problems: ['执行失败 ' + e.message.slice(0, 80)], last: [] };
        await cdp.send('Page.reload');
        await sleep(1200);
        if (!await waitReady(cdp)) throw new Error('异常后重载等待就绪失败');
      }
      results.push({ seed, problems: parsed.problems || [], last: parsed.last || [] });
    }

    const stateFingerprint = async () => {
      await cdp.evaluate(`(() => {
        const prog = document.getElementById('program');
        const closeBtn = document.getElementById('modalClose');
        if (prog && !prog.hidden && closeBtn) closeBtn.click();
        return true;
      })()`);
      await sleep(250);
      return cdp.evaluate(`(() => {
        const raw = String(location.hash || '').replace(/^#/, '');
        return raw.split('&').filter((p) => p && p.indexOf('d=') !== 0).join('&');
      })()`);
    };

    for (const seed of SEEDS.slice(0, 2)) {
      try {
        await cdp.evaluate(RUN(seed + 900, Math.min(STEPS, 30)), Math.min(STEPS, 30) * 120 + 20000);
        const before = await stateFingerprint();
        await cdp.evaluate("history.replaceState(null, '', location.pathname + location.search); true");
        await cdp.send('Page.reload');
        await sleep(1200);
        const ready = await waitReady(cdp, 160);
        if (!ready) {
          const diag = await cdp.evaluate(`JSON.stringify({
            href: location.href.slice(-40),
            rs: document.readyState,
            rows: document.querySelectorAll('#schedule .row, #grid .row').length,
            ready: window.__FULL_DATA_READY === true,
          })`).catch(() => 'no-dom');
          results.push({
            seed: seed + 900,
            problems: ['刷新一致性检查时页面未就绪（' + diag + '）'],
            last: ['刷新一致性'],
            label: '刷新一致性',
          });
          continue;
        }
        const after = await stateFingerprint();
        const ok = before && before === after;
        const problems = ok ? [] : [`刷新前后浏览状态不一致：${before} → ${after}`];
        results.push({ seed: seed + 900, problems, last: ['刷新一致性'], label: '刷新一致性' });
      } catch (e) {
        results.push({
          seed: seed + 900,
          problems: ['刷新一致性检查异常：' + String(e.message).slice(0, 80)],
          last: ['刷新一致性'],
          label: '刷新一致性',
        });
      }
    }

    const jsErrors = cdp.events.filter((e) => e.method === 'Runtime.exceptionThrown');
    console.log('状态不变量检查');
    for (const r of results) {
      const ok = r.problems.length === 0;
      const label = r.label ? r.label : '种子 ' + r.seed + '（' + STEPS + ' 步）';
      console.log(`  ${ok ? '✓' : '✗'} ${label}${ok ? '' : ' → ' + r.problems.join(' | ')}`);
      if (!ok) console.log(`    最后动作：${r.last.join(' → ')}`);
    }
    console.log(`  ${jsErrors.length === 0 ? '✓' : '✗'} 无 JS 异常 → ${jsErrors.length}`);
    for (const e of jsErrors.slice(0, 8)) {
      const d = e.params && e.params.exceptionDetails;
      const desc = (d && d.exception && (d.exception.description || d.exception.value)) || (d && d.text) || JSON.stringify(e.params).slice(0, 200);
      console.log('    [exception] ' + String(desc).split('\n').slice(0, 3).join(' | ').slice(0, 300));
    }
    const failed = results.filter((r) => r.problems.length).length + (jsErrors.length ? 1 : 0);
    console.log(`\n结果：${results.length + 1 - failed}/${results.length + 1} 通过`);
    if (failed) process.exitCode = 1;
  } finally {
    try { ws && ws.close(); } catch {}
    server.close();
    await disposeProfile(profile, child);
  }
}

main().catch((err) => {
  console.error('检查异常：' + err.message);
  process.exitCode = 1;
});
