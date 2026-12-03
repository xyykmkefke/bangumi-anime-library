// 状态不变量检查：用固定种子的随机交互序列驱动真实页面，每 10 步核对一次状态不变量。
//
// 为什么单独成一个脚本：最近几轮（v1.6.43 / v1.6.45 / v1.6.46）的缺陷都不是单个功能坏了，
// 而是「两个机制交叉后产生了第三种状态」——清单与墓碑同时存在、超界进度从没设防的入口进来、
// 移出的条目被批量操作复活。这类缺陷用「点这里应该发生什么」的用例很难覆盖，用不变量最好抓：
// 不管经过哪些操作，某些关系必须成立。
//
// 用法：npm run invariants [-- --seeds=7,42,1234 --steps=60]
// 退出码：0 全部通过；1 有不变量被破坏或出现 JS 异常

import { readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { profileDir, disposeProfile } from './profile-dir.mjs';
import { assertFlags, envChromePath } from './args.mjs';
import { startStaticServer } from './static-server.mjs';
import { acquireBrowserLock } from './browser-lock.mjs';


// 参数校验先于一切：拼错的开关不能被当成「没传」（见 scripts/args.mjs）
assertFlags({ prefixes: ['--seeds=', '--steps='] });
const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 8810;
const CDP_PORT = 9356;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

;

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
// 参数必须是整数：--seeds=abc 会被 Number() 折成 NaN 再被 filter 丢掉，
// 结果一个种子都不跑、只剩「无 JS 异常」一行，最后报「1/1 通过」退出 0——
// 门禁空转比跑失败更危险，因为它给的是「全绿」的错觉。与 args.mjs 的 envNumber
// 同一口径：值不合法就以 2 退出，不进入检查流程。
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
      // 默认 30s 是按单条检查估算的；长随机跑要按步数放宽（见 RUN_TIMEOUT），
      // 否则「跑得比你给自己的超时还久」会被当成产品失败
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

// 页面内执行：固定 LCG 种子保证可复现；每 10 步核对一次不变量
const RUN = (seed, steps) => `
(async function () {
  let s = ${seed};
  const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = [];
  const problems = [];

  const invariants = (tag) => {
    const map = JSON.parse(localStorage.getItem('yuc_my_anime_v1') || '{}');
    const del = JSON.parse(localStorage.getItem('yuc_deleted_v1') || '{}');
    // ① 清单与墓碑不可同时存在（v1.6.46 的缺陷态）
    const overlap = Object.keys(map).filter((k) => del[k]);
    if (overlap.length) problems.push(tag + ' overlap=' + overlap.slice(0, 3).join(','));
    // ② 状态值只能是四种之一
    const badStatus = Object.keys(map).filter((k) => ['want','doing','done','drop'].indexOf(map[k].s) < 0);
    if (badStatus.length) problems.push(tag + ' badStatus=' + badStatus.slice(0, 3).join(','));
    // ③ 时间戳必须是有限数字（NaN 会让排序与合并一起乱）
    const badTs = Object.keys(map).filter((k) => !isFinite(map[k].t) || !isFinite(map[k].u));
    if (badTs.length) problems.push(tag + ' badTs=' + badTs.slice(0, 3).join(','));
    // ④ 进度不能为负，也不能在总话数已知时超出（v1.6.45 的缺陷态）
    const byId = new Map((window.ANIME_DATA || []).map((x) => [String(x.i), x]));
    const badEp = Object.keys(map).filter((k) => {
      const e = map[k];
      const tot = Number((byId.get(k) || {}).e) || 0;
      const ep = Number(e.ep);
      return !isFinite(ep) || ep < 0 || (tot > 0 && ep > tot);
    });
    if (badEp.length) problems.push(tag + ' badEp=' + badEp.slice(0, 3).join(','));
    // ⑤ 平铺视图里一张卡都没有时，空态必须可见（否则是白屏）。
    //    看板/日历/分组有各自的容器（日历是 .cal-item，看板是分列），
    //    它们的空态由容器自己表达，不能按 .card 数量判定——否则全是误报。
    const gridEl = document.getElementById('grid');
    const flat = !/cal|board|timeline/.test(gridEl.className || '');
    const cards = gridEl.querySelectorAll('.card').length;
    const empty = document.getElementById('empty');
    if (flat && cards === 0 && empty.hidden) problems.push(tag + ' 0 cards but empty hidden');
    // ⑥ 结果栏的数字必须等于真的渲染出来的卡片数（分页时只比「没有更多」的情况）。
    //    v1.6.34 抓到过「收藏 3 部」与列表 1 部同屏，这条把它变成可执行检查。
    const more = document.getElementById('loadMore');
    const paged = more && !more.hidden;
    const label = Number((document.getElementById('resultCount') || {}).textContent);
    if (flat && !paged && isFinite(label) && label !== cards) {
      problems.push(tag + ' resultCount=' + label + ' 但渲染 ' + cards + ' 张');
    }
    // ⑦ 看板四列的卡片合计必须等于结果栏数字
    if (/board/.test(gridEl.className || '')) {
      const colCards = gridEl.querySelectorAll('.card').length;
      if (isFinite(label) && label !== colCards) {
        problems.push(tag + ' 看板列合计=' + colCards + ' 但结果栏=' + label);
      }
    }
  };

  const actions = [
    () => { document.querySelectorAll('.tab')[Math.floor(rnd() * 2)].click(); return 'tab'; },
    () => {
      const ys = [...document.querySelectorAll('#years .pill')];
      if (!ys.length) return 'no-year';
      pick(ys).click();
      return 'year';
    },
    () => {
      const ss = [...document.querySelectorAll('#seasons .pill')];
      if (!ss.length) return 'no-season';
      pick(ss).click();
      return 'season';
    },
    () => {
      const st = [...document.querySelectorAll('#statusRow [data-status]')];
      if (!st.length) return 'no-status';
      pick(st).click();
      return 'statusFilter';
    },
    () => {
      const sel = document.getElementById('viewSelect');
      const opts = [...sel.options].filter((o) => !o.disabled).map((o) => o.value);
      if (!opts.length) return 'no-view';
      sel.value = pick(opts);
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return 'view:' + sel.value;
    },
    () => {
      const b = document.getElementById('bulkBtn');
      if (!b) return 'no-bulk';
      b.click();
      return 'bulkToggle';
    },
    () => {
      const cards = [...document.querySelectorAll('#grid .card')];
      if (!cards.length) return 'no-cards';
      const t = pick(cards).querySelector('[data-act="toggle"]');
      if (!t) return 'no-toggle';
      t.click();
      return 'toggleMine';
    },
    () => {
      const btns = [...document.querySelectorAll('#grid .card [data-act="epplus"], #grid .card [data-act="epminus"]')];
      if (!btns.length) return 'no-ep';
      pick(btns).click();
      return 'epButton';
    },
    () => {
      const bar = document.getElementById('bulkBar');
      if (!bar || bar.hidden) return 'no-bulkbar';
      const btn = bar.querySelector('[data-bulk="doing"]');
      if (!btn) return 'no-bulk-apply';
      btn.click();
      return 'bulkApply';
    },
    () => {
      const links = [...document.querySelectorAll('#grid .card-link')];
      if (!links.length) return 'no-links';
      pick(links).click();
      return 'openDetail';
    },
    () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return 'escape';
    },
    () => {
      const input = document.getElementById('search');
      input.value = pick(['', 'fate', '第2季', '的', '-剧场版', '2026']);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return 'search:' + input.value;
    },
    () => {
      const box = document.getElementById('loadMore');
      const b = document.getElementById('loadMoreBtn');
      if (!b || !box || box.hidden) return 'no-more';
      b.click();
      return 'loadMore';
    }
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
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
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

    // 种 40 条覆盖四种状态，并混合不同进度，让随机动作有的可点
    await cdp.evaluate([
      '(function(){',
      '  var d = (window.ANIME_DATA || []).filter(function (x) { return (Number(x.e) || 0) > 2; }).slice(0, 40);',
      '  var map = {};',
      '  var st = ["want","doing","done","drop"];',
      '  d.forEach(function (x, i) { map[String(x.i)] = { s: st[i % 4], t: 1700000000000 + i, ep: i % 3, u: 1700000001000 + i }; });',
      "  localStorage.setItem('yuc_my_anime_v1', JSON.stringify(map));",
      "  localStorage.setItem('yuc_deleted_v1', '{}');",
      '  return Object.keys(map).length;',
      '})()',
    ].join('\n'));
    await cdp.send('Page.reload');
    await sleep(1200);
    if (!await waitReady(cdp)) throw new Error('重载后页面未就绪');

    for (const seed of SEEDS) {
      let parsed = { problems: ['未返回结果'], last: [] };
      // 每步固定等 120ms（见 RUN），超时要随步数放宽；否则 300 步（36s）会撞上
      // 30s 的默认超时，报出来的「执行失败 CDP 超时」看着像产品挂了，实际是工具自设的闹钟
      const runTimeout = STEPS * 120 + 20000;
      try {
        parsed = JSON.parse(await cdp.evaluate(RUN(seed, STEPS), runTimeout));
      } catch (e) {
        parsed = { problems: ['执行失败 ' + e.message.slice(0, 80)], last: [] };
        // 超时/异常时页面里的随机跑**还在继续**：不打断它，后面的检查会被它随机改动，
        // 报出来的会是「刷新前后浏览状态不一致」这类假失败（实测 8×300 步时出现过一次
        // y=1993 → y=1995，正是上一轮超时后遗留的循环还在点年份胶囊）。
        // 重载一次把页内循环掐掉，再从干净的浏览状态继续。
        await cdp.send('Page.reload');
        await sleep(1200);
        if (!await waitReady(cdp)) throw new Error('异常后重载等待就绪失败');
      }
      results.push({ seed, problems: parsed.problems || [], last: parsed.last || [] });
    }

    // 刷新一致性：把「偏好保存 / 恢复」从读代码核对变成可执行断言。
    // 做法：随机动作跑出某个状态 → 记下 hash（writeHash 会写全 16 个字段）→
    // 抹掉 hash 后重载（于是只能靠 prefs 恢复）→ 恢复出来的 hash 必须与记下的相同。
    // 少了这个检查，savePrefs 漏一个字段、applyStateMap 少解析一个键，都只有用户刷新时才发现。
    const stateFingerprint = async () => {
      // 关掉临时浮层（详情/命令面板/菜单），只留「浏览状态」
      await cdp.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true");
      await sleep(250);
      return cdp.evaluate(`(() => {
        const raw = String(location.hash || '').replace(/^#/, '');
        return raw.split('&').filter((p) => p && p.indexOf('d=') !== 0).join('&');
      })()`);
    };

    for (const seed of SEEDS.slice(0, 2)) {
      // 这一阶段前面刚跑了 N × STEPS 步随机交互，浏览器/profile 已经被压了一阵。
      // 就绪等待失败时**不能 throw**：那会把前面所有种子的结果一起丢掉，
      // 输出只剩一句「检查异常」，看起来像整套跑挂了（实测 6×300 步时出现过一次，
      // 拆成两组 3×300 又都通过——是长跑后的资源问题，不是产品问题）。
      // 改成记一条失败结果继续跑，并带上诊断信息。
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
            cards: document.querySelectorAll('#grid .card').length,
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