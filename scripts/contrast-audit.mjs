// 文字可见度审计：无头浏览器渲染页面，遍历纸色单主题 × 12 种 UI 状态下
// 所有可见文字，取计算后的前景色与实际生效背景色（含透明度合成、渐变近似、
// 图片底纹的最坏情况），按 WCAG AA（正文 4.5 / 大字 3.0）计算对比度。
// 用法：node scripts/contrast-audit.mjs [--check]
//   --check：不达标或任一状态审计失败时以 1 退出，可作为 CI 门禁

import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { profileDir, disposeProfile } from './profile-dir.mjs';
import { assertFlags, envChromePath } from './args.mjs';
import { startStaticServer } from './static-server.mjs';
import { acquireBrowserLock } from './browser-lock.mjs';


// 参数校验先于一切：拼错的开关不能被当成「没传」（见 scripts/args.mjs）
assertFlags({ flags: ['--check'] });
const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 8790;
const CDP_PORT = 9336;
const TIMEOUT_MS = 30000;
const CHECK = process.argv.includes('--check');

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

;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findBrowser() {
  const found = EDGE_CANDIDATES.find((p) => existsSync(p));
  if (!found) throw new Error('未找到 Edge/Chrome');
  return found;
}

async function getDebugPage() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json`);
      const pages = await res.json();
      const page = pages.find((t) => t.type === 'page' && String(t.url).includes(`:${PORT}`));
      if (page && page.webSocketDebuggerUrl) return page;
    } catch {}
    await sleep(250);
  }
  throw new Error('无法连接浏览器调试端口');
}

function createCdp(ws) {
  let seq = 0;
  const pending = new Map();
  function rejectAll(reason) {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    pending.clear();
  }
  ws.onclose = () => rejectAll('CDP 连接已关闭');
  ws.onerror = () => rejectAll('CDP 连接出错');
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      clearTimeout(entry.timer);
      pending.delete(msg.id);
      entry.resolve(msg);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP ${method} 超时`));
      }, TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.result?.exceptionDetails) {
      throw new Error('页面脚本异常：' + JSON.stringify(res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text));
    }
    return res.result?.result?.value;
  };
  return { send, evaluate };
}

// ---- 注入页面的审计逻辑（字符串形式）----
const AUDIT_FN = `(() => {
  function parseColor(c) {
    if (!c || c === 'transparent') return null;
    const m = c.match(/rgba?\\(([^)]+)\\)/);
    if (!m) return null;
    const p = m[1].split(',').map((s) => parseFloat(s.trim()));
    if (p.length >= 3) return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
    return null;
  }
  function lum(rgb) {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
  }
  function ratio(l1, l2) {
    const a = Math.max(l1, l2), b = Math.min(l1, l2);
    return (a + 0.05) / (b + 0.05);
  }
  function over(top, bottom) {
    const a = top[3];
    if (a >= 1) return [top[0], top[1], top[2], 1];
    return [
      top[0] * a + bottom[0] * (1 - a),
      top[1] * a + bottom[1] * (1 - a),
      top[2] * a + bottom[2] * (1 - a),
      a + bottom[3] * (1 - a),
    ];
  }
  function gradientAvg(bgImage) {
    const colors = (bgImage.match(/rgba?\\([^)]*\\)/g)) || [];
    if (!colors.length) return null;
    let r = 0, g = 0, b = 0, a = 0;
    for (const c of colors) {
      const p = parseColor(c);
      if (p) { r += p[0]; g += p[1]; b += p[2]; a += p[3]; }
    }
    const n = colors.length;
    return [r / n, g / n, b / n, a / n];
  }
  function desc(el) {
    const parts = [];
    let node = el;
    for (let i = 0; node && i < 4; i += 1, node = node.parentElement) {
      let s = node.tagName.toLowerCase();
      if (node.id && i === 0) s += '#' + node.id;
      const cls = (node.getAttribute && node.getAttribute('class') || '').split(/\\s+/).filter(Boolean).slice(0, 2).join('.');
      if (cls) s += '.' + cls;
      parts.push(s);
    }
    return parts.join(' < ');
  }
  function isVisible(el) {
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return false;
    if (parseFloat(st.opacity || '1') === 0) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    return true;
  }
  function auditOne(el, style) {
    const fg0 = parseColor(style.color);
    if (!fg0) return null;
    const op = parseFloat(style.opacity || '1');
    // 向上收集生效背景层（含渐变近似），同时探测图片底纹：
    // CSS 背景图 + 祖先子树中与元素矩形相交的 <img>（如封面芯片徽章）
    const layers = [];
    let imageBg = false;
    const elRect = el.getBoundingClientRect();
    let node = el;
    while (node && node.nodeType === 1) {
      const st = getComputedStyle(node);
      const lop = parseFloat(st.opacity || '1');
      const bgc = parseColor(st.backgroundColor);
      const bi = st.backgroundImage || 'none';
      if (/url\\(/.test(bi)) imageBg = true;
      if (!imageBg && node.tagName !== 'IMG' && node.querySelector && node.querySelector('img')) {
        for (const im of node.querySelectorAll('img')) {
          const r = im.getBoundingClientRect();
          const overlap = !(r.right < elRect.left || r.left > elRect.right ||
            r.bottom < elRect.top || r.top > elRect.bottom);
          if (overlap && r.width > 0 && r.height > 0) { imageBg = true; break; }
        }
      }
      if (bi !== 'none' && !/url\\(/.test(bi)) {
        const gi = gradientAvg(bi);
        if (gi) layers.push({ c: gi[3] >= 1 ? [gi[0], gi[1], gi[2], 1] : over(gi, bgc || [0, 0, 0, 1]), op: lop });
      } else if (bgc && bgc[3] > 0) {
        layers.push({ c: bgc, op: lop });
      }
      node = node.parentElement;
    }
    function compositeBg(base) {
      let acc = base;
      for (let i = layers.length - 1; i >= 0; i -= 1) {
        const L = layers[i];
        const c = [L.c[0], L.c[1], L.c[2], L.c[3] * L.op];
        acc = over(c, acc);
      }
      return acc;
    }
    const bgBlack = compositeBg([0, 0, 0, 1]);
    const bgWhite = compositeBg([255, 255, 255, 1]);
    // 有没有真正不透明的祖先底色：compositeBg 的种子 alpha=1，所以最终 alpha 恒为 1，
    // 用 bgBlack[3]>=0.99 判断永远成立——原先那个「白底近似」分支因此不可达。
    // 改为看收集到的层里是否存在不透明层；一层都没有（透明到根）时黑白两种底都算，取最差。
    const hasOpaqueLayer = layers.some((L) => L.c[3] * L.op >= 0.99);
    const bgs = imageBg || !hasOpaqueLayer ? [bgBlack, bgWhite] : [bgBlack];
    const size = parseFloat(style.fontSize);
    const weight = parseInt(style.fontWeight, 10) || 400;
    const isLarge = size >= 24 || (size >= 18.66 && weight >= 700);
    const thr = isLarge ? 3 : 4.5;
    let worst = null;
    for (const bg of bgs) {
      const effFg = over([fg0[0], fg0[1], fg0[2], fg0[3] * op], bg);
      const r = ratio(lum(effFg), lum(bg));
      if (!worst || r < worst.r) worst = { r, bg, effFg };
    }
    let text = '';
    for (const n of el.childNodes) {
      if (n.nodeType === 3 && n.textContent.trim()) { text = n.textContent.trim(); break; }
    }
    if (!text && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
      text = el.value || el.placeholder || '';
    }
    if (!text) return null;
    return {
      d: desc(el),
      t: text.slice(0, 16),
      fg: 'rgb(' + Math.round(worst.effFg[0]) + ',' + Math.round(worst.effFg[1]) + ',' + Math.round(worst.effFg[2]) + ')',
      bg: 'rgb(' + Math.round(worst.bg[0]) + ',' + Math.round(worst.bg[1]) + ',' + Math.round(worst.bg[2]) + ')',
      r: Math.round(worst.r * 100) / 100,
      thr,
      large: isLarge,
      img: imageBg,
    };
  }
  const out = [];
  const seen = new Set();
  let total = 0;
  const all = document.body.querySelectorAll('*');
  for (const el of all) {
    if (!isVisible(el)) continue;
    const style = getComputedStyle(el);
    // 文字本身不可见（color 的 alpha 为 0）时不算「可读文本」：
    // 例如未选中的勾选框里藏起来的 ✓、用文字占位的纯图形标记。
    const ownColor = parseColor(style.color);
    if (ownColor && ownColor[3] === 0) continue;
    // WCAG 1.4.3 豁免「未激活的界面组件」：禁用态控件不参与对比度审计。
    if (el.matches && el.matches(':disabled')) continue;
    if (el.closest && el.closest('fieldset[disabled]')) continue;
    let hasOwnText = false;
    for (const n of el.childNodes) {
      if (n.nodeType === 3 && n.textContent.trim()) { hasOwnText = true; break; }
    }
    const isInput = (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && (el.value || el.placeholder);
    if (!hasOwnText && !isInput) continue;
    // 有子元素承载文字的容器跳过，避免容器继承色重复上报
    if (hasOwnText && el.querySelector && el.children.length && style.color) {
      const onlyStructural = [...el.children].every((c) => {
        const cs = getComputedStyle(c);
        return cs.position === 'absolute' || cs.position === 'fixed';
      });
      if (!onlyStructural) continue;
    }
    const res = auditOne(el, style);
    if (!res) continue;
    total += 1;
    const key = res.d + '|' + res.fg + '|' + res.bg + '|' + res.thr + '|' + res.img;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(res);
    }
  }
  return { total, unique: out.length, items: out };
})()`;

// 状态清单按「番组表 / 纸色」改版后的信息架构重写：
// 三个一级入口（.navitem[data-tab]）、条目行 .row、右侧节目单 #program、
// 报头工具栏 #toolbar [data-tool]。每个 setup 都显式校验入口存在，
// 缺元素直接抛错——静默 no-op 会让审计退化成「背景页假通过」。
const STATES = [
  {
    name: '本季番组表',
    setup: "(function(){var t=document.querySelector('.navitem[data-tab=\"season\"]');if(!t)throw new Error('season 入口缺失');t.click();})()",
  },
  {
    name: '全库检索',
    setup: "(function(){var t=document.querySelector('.navitem[data-tab=\"all\"]');if(!t)throw new Error('all 入口缺失');t.click();})()",
  },
  {
    name: '全库检索 + 生效筛选',
    setup: "(function(){var b=document.getElementById('unseenBtn');if(!b)throw new Error('unseenBtn 缺失');b.click();if(b.getAttribute('aria-pressed')!=='true')throw new Error('筛选未生效');})()",
    cleanup: "(function(){var b=document.getElementById('unseenBtn');if(b&&b.getAttribute('aria-pressed')==='true')b.click();})()",
  },
  {
    name: '节目单',
    setup: "(function(){var l=document.querySelector('#grid .row .row-link');if(!l)throw new Error('条目行缺失');l.click();})()",
    cleanup: "(function(){var c=document.getElementById('modalClose');if(c&&!document.getElementById('program').hidden)c.click();})()",
  },
  {
    name: '节目单 + 状态选项',
    setup: "(function(){var l=document.querySelector('#grid .row .row-link');if(!l)throw new Error('条目行缺失');l.click();var t=document.getElementById('detailToggle');if(!t)throw new Error('detailToggle 缺失');t.click();if(document.getElementById('statusOpts').hidden)throw new Error('状态选项未展开');})()",
    cleanup: "(function(){var c=document.getElementById('modalClose');if(c&&!document.getElementById('program').hidden)c.click();})()",
  },
  {
    name: '我的番剧',
    setup: "(function(){var t=document.querySelector('.navitem[data-tab=\"mine\"]');if(!t)throw new Error('mine 入口缺失');t.click();})()",
  },
  {
    name: '我的番剧 + 批量选择',
    setup: "(function(){var b=document.getElementById('bulkBtn');if(!b)throw new Error('bulkBtn 缺失');b.click();var s=document.querySelector('#grid .row .selbox');if(!s)throw new Error('勾选框缺失');s.click();if(document.getElementById('bulkBar').hidden)throw new Error('批量栏未出现');})()",
    cleanup: "(function(){var c=document.querySelector('[data-bulk=\"cancel\"]');if(c)c.click();})()",
  },
  {
    name: '设置浮层',
    setup: "(function(){var t=document.querySelector('#toolbar [data-tool=\"settings\"]');if(!t)throw new Error('settings 入口缺失');t.click();var m=document.getElementById('settingsModal');if(m.hidden)throw new Error('设置浮层未打开');var lg=document.querySelector('#fontSeg [data-font=\"lg\"]');if(!lg)throw new Error('字号分段缺失');lg.click();})()",
    cleanup: "(function(){var c=document.getElementById('settingsClose');if(c)c.click();})()",
  },
  {
    name: '云同步浮层',
    setup: "(function(){var t=document.querySelector('#toolbar [data-tool=\"sync\"]');if(!t)throw new Error('sync 入口缺失');t.click();var m=document.getElementById('syncModal');if(m.hidden)throw new Error('同步浮层未打开');})()",
    cleanup: "(function(){var c=document.getElementById('syncMask');if(c)c.click();})()",
  },
  {
    name: '帮助浮层',
    setup: "(function(){var t=document.getElementById('helpBtn');if(!t)throw new Error('helpBtn 缺失');t.click();if(document.getElementById('help').hidden)throw new Error('帮助浮层未打开');})()",
    cleanup: "(function(){var c=document.getElementById('helpClose');if(c)c.click();})()",
  },
  {
    name: '离线提示 + Toast + 存储警告',
    setup: "(function(){document.getElementById('offlineBar').hidden=false;document.getElementById('storageWarn').hidden=false;var t=document.getElementById('toast');t.textContent='已加入我的番剧：离线状态提示文本';t.classList.add('show');})()",
    cleanup: "(function(){document.getElementById('offlineBar').hidden=true;document.getElementById('storageWarn').hidden=true;var t=document.getElementById('toast');t.classList.remove('show');})()",
  },
  {
    name: '我的番剧空态',
    // 「清空」按钮会弹原生 confirm()，CDP 的 evaluate 会被对话框卡到超时；
    // 这里临时把 confirm 打桩为「确定」，仍然走应用真实的清空路径。
    // （不用 storage 事件：应用对清单是按时间戳合并，空盘不会删掉内存里的条目。）
    setup: "(async function(){var t=document.querySelector('.navitem[data-tab=\"mine\"]');if(!t)throw new Error('mine 入口缺失');t.click();var c=document.getElementById('clearBtn');if(!c)throw new Error('clearBtn 缺失');var orig=window.confirm;window.confirm=function(){return true;};try{c.click();}finally{window.confirm=orig;}for(var i=0;i<30;i+=1){if(!document.getElementById('empty').hidden)return true;await new Promise(function(r){setTimeout(r,100)});}throw new Error('空态未出现');})()",
  },
];

async function main() {
  const browser = findBrowser();
  // 锁必须先拿：删 profile 与绑端口都是破坏性准备，原顺序下并发/残留实例
  // 会删掉正在运行那一轮的 profile，或直接 EADDRINUSE 退出。profile 也改成
  // 每轮唯一（其余验收脚本同为 pid+时间戳），杜绝互删。
  await acquireBrowserLock({ label: 'contrast-audit' });
  const profile = profileDir('contrast-' + process.pid + '-' + Date.now());
  await rmSafe(profile);
  const server = await startStaticServer(ROOT, PORT);
  let child = null;
  let ws = null;
  let auditFailed = false;
  const report = { paper: {} };

  try {
    child = spawn(
      browser,
      [
        '--headless=new',
        '--disable-gpu',
        '--hide-scrollbars',
        '--no-first-run',
        ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
        `--remote-debugging-port=${CDP_PORT}`,
        `--user-data-dir=${profile}`,
        '--window-size=1440,1100',
        `http://127.0.0.1:${PORT}/`,
      ],
      { stdio: 'ignore' },
    );

    const page = await getDebugPage();
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = reject;
    });
    const cdp = createCdp(ws);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    // 等待渲染与全库补齐。默认页签已改为「我的番剧」（5bb9ad3），空收藏时首屏渲染的是
    // 空态而不是 .row，旧判据「#schedule/#grid 有 .row」会在全新 profile 上永远等不到。
    // 改为校验应用已完成首轮渲染（#resultCount 有值且网格/番组表已撤掉 aria-busy）且全库就绪；
    // 下方随后会预置 8 条收藏并 reload，12 个状态各自仍有 setup 强校验与覆盖量下限 300。
    // 全库数据在 localhost 走同源 data/anime-data.js，这里给 60s 余量防并发排队。
    let firstReady = false;
    for (let i = 0; i < 240; i += 1) {
      try {
        if (await cdp.evaluate("window.__FULL_DATA_READY === true && document.getElementById('resultCount') && document.getElementById('resultCount').textContent.trim() !== ''")) {
          firstReady = true;
          break;
        }
      } catch {}
      await sleep(250);
    }
    // 页面没就绪时继续审计只会得到空 DOM 的"全绿"，必须当作硬失败
    if (!firstReady) throw new Error('页面未就绪（60s 内条目行或 __FULL_DATA_READY 未就位），审计结果不可信');

    // 预置 4 种追番状态各 2 条，让「我的番剧」的四个分组、状态标记与进度控件都参与审计。
    // 两个细节都写对才生效：① 每次要取**不同**条目（原先 find 恒返回首条，
    // pick 只剩 1 个键，最终状态是 drop）；② 存储字段名必须是 s/t/ep/u
    // （index.html normalizeEntry 只认这四个，写 status/addedAt 会被折成 done）。
    await cdp.evaluate(`(function(){
      var cand = (window.ANIME_DATA || []).filter(function(x){ return (Number(x.e) || 0) > 1; });
      var pick = {};
      ['want','doing','done','drop'].forEach(function(s, k){
        for (var j = 0; j < 2; j += 1) {
          var it = cand[k * 2 + j];
          if (it) pick[String(it.i)] = { s: s, ep: 1 + j, t: Date.now() - (k * 2 + j) * 864e5, u: Date.now() };
        }
      });
      localStorage.setItem('yuc_my_anime_v1', JSON.stringify(pick));
      localStorage.removeItem('yuc_deleted_v1');
    })()`);
    // 清掉旧 window 上的标记，避免 reload 尚未导航完成时在旧上下文里读到残留的 true
    await cdp.evaluate('window.__FULL_DATA_READY = false; true').catch(() => {});
    await cdp.send('Page.reload');
    for (let i = 0; i < 240; i += 1) {
      try {
        if (await cdp.evaluate('window.__FULL_DATA_READY === true && document.querySelectorAll("#grid .row").length > 0')) break;
      } catch {}
      await sleep(250);
    }
    await sleep(300);

    let failedStates = 0;
    async function runStates() {
      const allItems = [];
      let totalText = 0;
      for (const st of STATES) {
        try {
          await cdp.evaluate(st.setup);
        } catch (err) {
          failedStates += 1;
          console.log(`  [跳过] ${st.name}：setup 失败 ${err.message.slice(0, 60)}`);
          continue;
        }
        await sleep(450);
        let res = null;
        try {
          res = await cdp.evaluate(AUDIT_FN);
        } catch (err) {
          failedStates += 1;
          console.log(`  [跳过] ${st.name}：审计失败 ${err.message.slice(0, 60)}`);
        }
        if (st.cleanup) {
          try { await cdp.evaluate(st.cleanup); } catch {}
          await sleep(250);
        }
        // setup 是空操作（弹窗没打开、容器被藏）时审计的是背景页，会给出假通过
        if (!res || !(res.total > 0)) {
          failedStates += 1;
          console.log(`  [失败] ${st.name}：该状态没有可审计文本（setup 可能未生效）`);
          continue;
        }
        if (res) {
          totalText += res.total;
          for (const it of res.items) allItems.push({ state: st.name, ...it });
        }
      }
      // 跨状态去重（同 selector+颜色组合只在最相关状态报一次）
      const seen = new Set();
      const uniq = [];
      for (const it of allItems) {
        const key = it.d + '|' + it.fg + '|' + it.bg + '|' + it.thr;
        if (seen.has(key)) continue;
        seen.add(key);
        uniq.push(it);
      }
      // 覆盖量下限：改版后单主题、12 个状态，正常在数百处文本实例；
      // 骤降说明渲染或审计逻辑坏了（实测基线见 .loop/contrast-report.md）
      if (totalText < 300) {
        failedStates += 1;
        console.log(`  [失败] 仅覆盖 ${totalText} 处文本，低于下限 300，结论不可信`);
      }
      report.paper = { totalText, issues: uniq };
    }

    console.log('== 纸色主题 ==');
    // 关闭过渡/动画，避免采到中间色
    await cdp.evaluate(`(() => {
      const s = document.createElement('style');
      s.id = '__contrast_static';
      s.textContent = '*,*::before,*::after{transition:none!important;animation:none!important}';
      document.head.appendChild(s);
    })()`);
    await runStates();

    // ---- 输出报告 ----
    const fmt = (r) => r.toFixed(2);
    const lines = [];
    let worstCount = 0;
    {
      const issues = report.paper.issues.filter((x) => x.r < x.thr);
      const pass = report.paper.issues.length - issues.length;
      console.log(`\n[纸色] 覆盖文字实例 ${report.paper.totalText}，去重组合 ${report.paper.issues.length}：通过 ${pass}，不达标 ${issues.length}`);
      issues.sort((a, b) => a.r - b.r);
      lines.push(`\n## 纸色主题（不达标 ${issues.length} / 组合 ${report.paper.issues.length}）`);
      for (const it of issues) {
        worstCount += 1;
        const line = `- [${fmt(it.r)} < ${it.thr}] ${it.state}｜${it.d}｜"${it.t}"｜前景 ${it.fg} / 背景 ${it.bg}${it.img ? '（图片底纹，按最坏情况）' : ''}`;
        lines.push(line);
        console.log(line);
      }
      // 边缘可读（3.0~阈值）单独列出供参考
      const borderline = report.paper.issues.filter((x) => x.r >= x.thr && x.r < x.thr + 1);
      if (borderline.length) {
        lines.push(`\n### 边缘可读（达标但余量 < 1.0）`);
        for (const it of borderline) lines.push(`- [${fmt(it.r)}] ${it.state}｜${it.d}｜"${it.t}"｜前景 ${it.fg} / 背景 ${it.bg}`);
      }
    }

    await mkdir(path.join(ROOT, '.loop'), { recursive: true });
    const header = `# 文字可见度审计报告\n\n生成时间：${new Date().toLocaleString('zh-CN')}\n标准：WCAG AA（正文 ≥ 4.5，大字 ≥ 3.0；大字 = ≥24px 或 ≥18.66px 且粗体）\n范围：纸色单主题 × ${STATES.length} 种 UI 状态；图片底纹上的文字按最坏情况（芯片下垫纯黑/纯白）取最小值。\n局限：伪元素 content 文本未覆盖；图片实际像素不可预知，图片底纹结论为最坏情况。\n`;
    await writeFile(path.join(ROOT, '.loop', 'contrast-report.md'), header + lines.join('\n') + '\n', 'utf8');
    console.log(`\n报告已写入 .loop/contrast-report.md；不达标组合 ${worstCount} 个。`);
    if (CHECK) {
      auditFailed = worstCount > 0 || failedStates > 0;
      console.log(auditFailed
        ? `\n[check] 审计未通过：不达标 ${worstCount}，失败状态 ${failedStates}`
        : '\n[check] 审计通过');
    }
  } finally {
    try { ws && ws.close(); } catch {}
    server.close();
    await disposeProfile(profile, child);
  }
  setImmediate(() => process.exit(auditFailed ? 1 : 0));
}

async function rmSafe(p) {
  try {
    const { rm } = await import('node:fs/promises');
    await rm(p, { recursive: true, force: true });
  } catch {}
}

main().catch((err) => {
  console.error('审计异常：' + err.message);
  process.exitCode = 1;
  setImmediate(() => process.exit(1));
});
