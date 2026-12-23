// 从 Bangumi 镜像 API 抓取历年番剧数据，按季度分文件缓存后合并为 data/anime-data.js
// 用法：node scripts/fetch-bangumi.mjs [--refresh] [--dry-run] [--allow-shrink] [--keep-existing]
// 已抓取的季度会自动跳过，可重复运行增量补齐。
// --dry-run：只做源预检、缓存统计与快照年龄报告，不写任何数据文件。
// --allow-shrink：本次合并条数不足现有 90% 时仍允许写盘（默认拒写）。
// --keep-existing：条目集合与其余字段沿用现有快照，只从季度缓存补放送星期（w）。

import { mkdir, readFile, access } from 'node:fs/promises';
import path from 'node:path';
import { assertFlags, envNumber } from './args.mjs';
import { buildLite } from './build-lite.mjs';
import { initials } from './build-pinyin.mjs';
import { genreIdsFromNames, rawTagNames } from './genres.mjs';
import { isRealDate, writeFileAtomic as writeAtomic } from './lib/data-kit.mjs';

// 抓取源：默认第三方镜像。若该镜像失效，可通过 BGM_API_BASE 环境变量指向
// 兼容同样 /v0/search/subjects 协议的替代镜像，无需改代码：
//   BGM_API_BASE=https://<备用镜像> npm run fetch-data
// 注意：api.bgm.tv 官方接口协议/限流不同，不能直接用；切换前先确认返回结构兼容。

// 参数校验先于一切：拼错的开关不能被当成「没传」（见 scripts/args.mjs）
assertFlags({ flags: ['--refresh', '--dry-run', '--allow-shrink', '--keep-existing'] });
const BASE = (process.env.BGM_API_BASE || 'https://bgmapi.anibt.net').replace(/\/+$/, '');
const START_YEAR = 1990;
// 下次季度刷新可用 END_YEAR=2027 覆盖，无需改代码
const END_YEAR = envNumber('END_YEAR', 2026, { min: 1990, max: 2100 });
const PAGE_SIZE = 20;
const DELAY_MS = 800;
const USER_AGENT = 'yuc-anime-list/1.0';
// --refresh：忽略已有季度缓存，重新抓取（用于补充 tag 等新字段）
const REFRESH = process.argv.includes('--refresh');
// --dry-run：只预检与统计，不写数据文件
const DRY = process.argv.includes('--dry-run');
// --allow-shrink：显式接受缩水（本次合并条数不足现有 90%）时仍写盘
const ALLOW_SHRINK = process.argv.includes('--allow-shrink');
// --keep-existing：只给现有快照补字段，不改变条目集合（见 keepExisting）
const KEEP_EXISTING = process.argv.includes('--keep-existing');

const rootDir = path.resolve(import.meta.dirname, '..');
const buildDir = path.join(rootDir, 'data', 'build');
const outFile = path.join(rootDir, 'data', 'anime-data.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pad = (n) => String(n).padStart(2, '0');

function buildQuarters() {
  const list = [];
  // 未来季度不进入计划：避免把空缓存写进 data/build 后被后续刷新跳过
  const today = new Date().toISOString().slice(0, 10);
  for (let year = START_YEAR; year <= END_YEAR; year += 1) {
    for (const month of [1, 4, 7, 10]) {
      const nextYear = month === 10 ? year + 1 : year;
      const nextMonth = month === 10 ? 1 : month + 3;
      const q = {
        key: `${year}${pad(month)}`,
        start: `${year}-${pad(month)}-01`,
        end: `${nextYear}-${pad(nextMonth)}-01`,
      };
      if (q.start <= today) list.push(q);
    }
  }
  return list;
}

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

// 原子写 writeAtomic 来自 ./lib/data-kit.mjs（单一真源，含失败清理）

// 缓存读取一律走这里：损坏/被截断/结构不对都当作「没有缓存」，交给调用方重抓，
// 不能让 JSON.parse 的 SyntaxError 直接掀掉整轮（那会连离线重建也做不了）。
// 新格式是 { generatedAt, count, items }：空数组、无 count 的旧格式都视为损坏，
// 命中即重抓——否则一个静默写空的季度会被下一轮当成「合法空季度」永久跳过。
// 旧格式裸数组仅在 allowLegacy（离线重建 / 抓取失败回退）时读取，避免历史缓存全废。
async function readCache(file, { allowLegacy = false } = {}) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    if (Array.isArray(parsed)) {
      if (!parsed.length) return null; // 空数组一律损坏，不能当空季度缓存
      return allowLegacy ? parsed : null;
    }
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.items)) {
      const count = Number(parsed.count);
      // count 必须存在且与 items 对齐；count=0 还要有生成时间（源确认 total=0 才写得出）
      if (!Number.isInteger(count) || count < 0 || count !== parsed.items.length) return null;
      if (!count && !parsed.generatedAt) return null;
      return parsed.items;
    }
    return null;
  } catch {
    return null;
  }
}

// 现有快照的条目数以 ANIME_META.count 为基线。文件不存在视为首次生成（0）；
// 文件在却读不出 count 时不能当成 0——那会让缩水保护失效、一次残缺抓取直接覆盖主库。
async function readExistingCount() {
  if (!(await exists(outFile))) return 0;
  let count = null;
  try {
    const src = await readFile(outFile, 'utf8');
    const m = src.match(/window\.ANIME_META\s*=\s*(\{[\s\S]*?\});/);
    count = Number(m ? JSON.parse(m[1]).count : NaN);
  } catch {
    count = null;
  }
  if (!Number.isInteger(count) || count < 0) {
    throw new Error('现有 data/anime-data.js 的 ANIME_META.count 不可读，已中止写入；请先修复现有快照再重跑');
  }
  return count;
}

// 缩水判定（纯函数，不碰 IO）：本次合并条数低于现有条数的 90% 即视为异常。
// 恰好 90%（如 1000→900）放行，899 拒写。
function isShrink(nextCount, prevCount) {
  return Number.isFinite(prevCount) && prevCount > 0 && nextCount < prevCount * 0.9;
}

async function requestPage(start, end, offset) {
  const payload = {
    keyword: '',
    sort: 'heat',
    filter: { type: [2], air_date: [`>=${start}`, `<${end}`] },
  };
  const url = `${BASE}/v0/search/subjects?limit=${PAGE_SIZE}&offset=${offset}`;

  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30000),
      });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        // 4xx 里只有 408/429 值得重试：400（payload 不兼容）、403、404 重试四次
        // 只是白等 12 秒。429 按 Retry-After 等，避免把镜像打过载。
        if (res.status < 500 && res.status !== 408 && res.status !== 429) err.fatal = true;
        if (res.status === 429) {
          const secs = Number(res.headers.get('retry-after'));
          if (Number.isFinite(secs) && secs > 0) err.retryAfter = Math.min(secs * 1000, 60000);
        }
        throw err;
      }
      return await res.json();
    } catch (err) {
      if (err.fatal || attempt === 4) throw err;
      const base = err.retryAfter || attempt * 2000;
      const wait = base + Math.floor(Math.random() * 500); // 抖动，避免多季度同时重试
      console.warn(`    重试 ${attempt}/4：${err.message}，${wait}ms 后继续`);
      await sleep(wait);
    }
  }
}

function toRegion(metaTags = [], tags = []) {
  const all = [...metaTags, ...tags.map((t) => t.name)];
  if (all.includes('日本')) return '日本';
  if (all.includes('中国') || all.includes('国产')) return '中国';
  if (all.includes('韩国')) return '韩国';
  if (all.includes('美国')) return '美国';
  return '';
}

// 从 infobox 抽出「别名」条目。Bangumi 的 value 有三种形态，实测都出现过：
//   1) [{ v: 'Sousou no Frieren' }, { v: '葬送的芙莉蓮' }]   ← 最常见
//   2) [{ k: '台湾译名', v: '超超超超喜歡你的 100 個女朋友' }, ...]  ← 带分类标签
//   3) '单个字符串'
// 别名是「用户能不能搜到」的关键：英文名、罗马字、台湾译名、粉丝简称（re0 第三季）都在这里，
// 而 name / name_cn 只存官方两种写法。抽不到就等于这些写法全都搜不到。
const ALIAS_MAX = 8;        // 单条上限，防个别条目别名爆炸（实测最多 20+）
const ALIAS_MIN_LEN = 2;    // 单字符别名没有检索价值，还会制造大范围误命中

function aliasList(item) {
  const boxes = Array.isArray(item.infobox) ? item.infobox : [];
  const out = [];
  const seen = new Set();
  const skip = new Set([String(item.name || '').trim(), String(item.name_cn || '').trim()].filter(Boolean));

  const push = (raw) => {
    const v = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
    if (v.length < ALIAS_MIN_LEN) return;
    if (skip.has(v)) return;                 // 与主名重复的不必再存一份
    const k = v.toLowerCase();               // 大小写不同视为同一个
    if (seen.has(k)) return;
    seen.add(k);
    out.push(v);
  };

  for (const box of boxes) {
    if (!box || !/别名|alias|译名/i.test(String(box.key || ''))) continue;
    const val = box.value;
    if (Array.isArray(val)) {
      for (const one of val) {
        if (one && typeof one === 'object') push(one.v);
        else if (typeof one === 'string') push(one);
      }
    } else if (typeof val === 'string') {
      // 少数条目用顿号/斜杠把多个别名挤在一格里
      val.split(/[、/／|｜]/).forEach(push);
    }
  }
  return out.slice(0, ALIAS_MAX);
}

// 放送星期 → 1..7（周一=1 … 周日=7），0 表示「星期未定」。
// 镜像 infobox 的键固定为「放送星期」，值实测是 "星期六" 这类整串（2026-12-11 抽样 120 条：
// 命中 71 条，键名全一致、值全是字符串、没有第二种形态）。但这个字段没有受控词表——
// 探针另见过 "每天"、以及一格里挤着多个星期的写法——所以只认「能唯一映射到七栏」的写法，
// 其余一律按「未定」处理并计数告警。绝不用首播日期反推冒充：date 与放送星期有 2/116 不一致。
const WEEKDAY_CHAR = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7 };
const WEEKDAY_RE = /(?:星期|周|週)([一二三四五六日])/g;
const oddWeekdays = { count: 0, samples: new Set() };

function airWeekday(item) {
  const boxes = Array.isArray(item.infobox) ? item.infobox : [];
  const found = new Set();
  let raw = '';
  for (const box of boxes) {
    if (!box || String(box.key || '').trim() !== '放送星期') continue;
    const val = box.value;
    const parts = Array.isArray(val) ? val : [val];
    for (const one of parts) {
      const text = String((one && typeof one === 'object' ? one.v : one) ?? '').trim();
      if (!text) continue;
      raw = text;
      for (const m of text.matchAll(WEEKDAY_RE)) found.add(WEEKDAY_CHAR[m[1]]);
    }
  }
  if (!raw) return 0;
  if (found.size === 1) return found.values().next().value;
  oddWeekdays.count += 1;
  if (oddWeekdays.samples.size < 8) oddWeekdays.samples.add(raw);
  return 0;
}

// isRealDate 来自 ./lib/data-kit.mjs（与 check-data 同口径，单一真源）

function slim(item) {
  // 没有可用 id 的条目不能进快照：下游去重靠 item.i，undefined 会把第一条之后
  // 同批所有条目都当成重复丢掉，且没有任何告警。
  const id = Number(item.id);
  if (!Number.isInteger(id) || id <= 0) return null;
  // 评分/话数/日期在源里可能是 null、字符串或越界值：先归一再落盘，
  // 别把「9.9 分」「-1 话」「2024-13-40」写进快照等 check-data 事后才发现。
  const score = Number(item.rating?.score);
  const eps = Number(item.eps || item.total_episodes || 0);
  const date = String(item.date || '');
  // rt 只写入季度缓存，便于以后调整题材映射时离线重算；不会进入 anime-data.js
  const tagNames = rawTagNames(item.meta_tags, item.tags);
  return {
    i: id,
    n: item.name || '',
    cn: item.name_cn || '',
    d: isRealDate(date) ? date : '',
    w: airWeekday(item),
    p: item.platform || '',
    e: Number.isInteger(eps) && eps >= 0 ? eps : 0,
    s: Number.isFinite(score) && score >= 0 && score <= 10 ? score : 0,
    rk: item.rating?.rank || 0,
    h: item.collection?.collect || 0,
    g: toRegion(item.meta_tags, item.tags),
    img: item.images?.common || item.images?.large || '',
    py: initials(item.name_cn || item.name || ''),
    al: aliasList(item),
    rt: tagNames,
    tg: genreIdsFromNames(tagNames),
  };
}

async function crawlQuarter(quarter) {
  const items = [];
  let offset = 0;
  let total = Infinity;
  let reportedTotal = null; // 源明确声明的总量；null=未声明，0=合法空季度
  let skipped = 0;

  while (offset < total) {
    const data = await requestPage(quarter.start, quarter.end, offset);
    // total 缺失/为 0 时不能当成「已抓完」：镜像省略该字段时原先只会留下首页 20 条，
    // 整个季度静默截断。未知总量按「翻到短页为止」处理。
    const reported = Number(data.total);
    reportedTotal = Number.isFinite(reported) && reported >= 0 ? reported : null;
    total = reportedTotal > 0 ? reportedTotal : Infinity;
    const page = Array.isArray(data.data) ? data.data : [];
    for (const raw of page) {
      if (raw.nsfw) continue;
      const one = slim(raw);
      if (one) items.push(one);
      else skipped += 1;
    }
    offset += page.length;
    if (!page.length) {
      // 首页空页：除非源明确说 total=0，否则是限流/镜像异常，绝不能落空缓存
      if (offset === 0 && reportedTotal !== 0) {
        throw new Error(`${quarter.key} 首页返回空数据（total=${data.total ?? '未声明'}），拒绝写入空缓存`);
      }
      break; // offset>0：翻到末页后的空页，正常结束
    }
    if (page.length < PAGE_SIZE) {
      // 短页却没取满源声明的总量 = 分页静默截断，落盘会永久丢失后半季度
      if (Number.isFinite(total) && offset < total) {
        throw new Error(`${quarter.key} 只取到 ${offset}/${total} 条便遇到短页，拒绝写入残缺缓存`);
      }
      break;
    }
    if (offset < total) await sleep(DELAY_MS);
  }
  if (skipped) console.warn(`    ${quarter.key} 跳过 ${skipped} 条无法解析的条目`);

  // 只有抓到条目、或源确认 total=0，才允许写缓存；否则空数组会让本季度永久静默丢失
  if (!items.length && reportedTotal !== 0) {
    throw new Error(`${quarter.key} 本轮没有可用条目且源未确认 total=0，拒绝写入空缓存`);
  }
  await writeAtomic(
    path.join(buildDir, `${quarter.key}.json`),
    JSON.stringify({
      generatedAt: new Date().toISOString(),
      count: items.length,
      items,
    }),
  );
  return items.length;
}

// 启动前连通性预检：避免源失效时逐季度重试 148 次才失败。
// 行为：源不可达时，若季度缓存完整则自动离线重建；否则明确失败并给出指引。
async function probeSource(quarters) {
  const url = `${BASE}/v0/search/subjects?limit=1&offset=0`;
  // 用计划中最新一个季度做连通性探测，而不是硬编码 2026-01
  const latest = quarters[quarters.length - 1];
  const payload = {
    keyword: '',
    sort: 'heat',
    filter: { type: [2], air_date: [`>=${latest.start}`, `<${latest.end}`] },
  };
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!Array.isArray(data.data)) throw new Error('返回结构缺少 data 数组，镜像协议不兼容');
    console.log(`抓取源可用：${BASE}`);
    return 'online';
  } catch (err) {
    console.warn(`抓取源不可达：${BASE}（${err.message}）`);
  }

  // 源不可达：检查季度缓存是否齐全
  const missing = [];
  for (const q of quarters) {
    if (!(await exists(path.join(buildDir, `${q.key}.json`)))) missing.push(q.key);
  }
  if (missing.length === 0 && !REFRESH) {
    console.warn(`季度缓存完整（${quarters.length}/${quarters.length}），转为离线重建，不联网。`);
    return 'offline';
  }
  console.error('无法继续：');
  if (REFRESH) {
    console.error('  - 当前为 --refresh 模式，强制刷新必须联网（已有缓存也不能替代）');
  } else {
    console.error(`  - 缺失季度缓存 ${missing.length} 个：${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ' …' : ''}`);
  }
  console.error('处理方式：');
  console.error('  1. 设置 BGM_API_BASE 指向兼容 /v0/search/subjects 协议的备用镜像后重试');
  console.error('  2. 或去掉 --refresh，用现有季度缓存离线重建');
  console.error('  3. 注意：api.bgm.tv 官方接口协议不同，不可直接作为备用源');
  throw new Error('抓取源不可达且季度缓存不完整');
}

// --keep-existing 用：把现有快照的 META 与条目读回来（只读，读不出来就明说，不能猜）
async function readExistingSnapshot() {
  if (!(await exists(outFile))) {
    throw new Error('--keep-existing 需要现有 data/anime-data.js，但文件不存在');
  }
  const src = await readFile(outFile, 'utf8');
  const metaMatch = src.match(/window\.ANIME_META\s*=\s*(\{[\s\S]*?\});/);
  const start = src.indexOf('window.ANIME_DATA');
  const open = src.indexOf('[', start);
  const close = src.lastIndexOf(']');
  if (!metaMatch || start < 0 || open < 0 || close < 0) {
    throw new Error('--keep-existing 无法解析现有 data/anime-data.js，已中止');
  }
  let data;
  try {
    data = JSON.parse(src.slice(open, close + 1));
  } catch (err) {
    throw new Error(`--keep-existing 读现有条目失败：${err.message}`);
  }
  if (!Array.isArray(data)) throw new Error('--keep-existing 读到的条目不是数组');
  return { meta: JSON.parse(metaMatch[1]), data };
}

// --keep-existing：条目集合与其余字段全部沿用现有快照，只从本轮季度缓存补放送星期（w）。
// 为什么需要它：镜像现在每季给出的条目数是旧快照的两倍（2026-12-11 实测：1990-01 旧 15 /
// 新 45，2016-10 旧 138 / 新 258），全量重抓会让条目数与体积一起翻倍——那是独立议题，
// 不该混在「补一个字段」里。META 除字段确有变化时更新 generatedAt 外原样保留。
async function keepExisting(all, fetched) {
  const { meta, data } = await readExistingSnapshot();
  const crawledIds = new Set();
  const weekdayById = new Map();
  for (const item of all) {
    crawledIds.add(item.i);
    if (item.w) weekdayById.set(item.i, item.w);
  }

  let patched = 0;
  let cleared = 0;
  let absent = 0;
  const kept = data.map((x) => {
    const id = Number(x.i);
    if (!crawledIds.has(id)) absent += 1;
    const w = weekdayById.get(id);
    if (w) {
      if (x.w === w) return x;
      patched += 1;
      return { ...x, w };
    }
    if (x.w == null) return x;
    cleared += 1;
    const rest = { ...x };
    delete rest.w;
    return rest;
  });

  // 字段真的变了就刷新 generatedAt：沿用旧时间戳会让补完 w 的快照在 CDN 上一直不更新。
  // 没有变化则原样保留，避免无意义地重写主库与 lite。
  const nextMeta = (patched || cleared) ? { ...meta, generatedAt: new Date().toISOString() } : meta;
  const content = `// 由 scripts/fetch-bangumi.mjs 生成，请勿手动修改\nwindow.ANIME_META = ${JSON.stringify(nextMeta)};\nwindow.ANIME_DATA = ${JSON.stringify(kept)};\n`;
  await writeAtomic(outFile, content);
  await buildLite();

  const covered = kept.filter((x) => x.w).length;
  console.log(`完成（--keep-existing）：沿用现有 ${kept.length} 部；补上放送星期 ${patched} 条，清掉 ${cleared} 条；覆盖 ${covered}/${kept.length}（${(covered / kept.length * 100).toFixed(1)}%）；本轮抓取里未出现的旧条目 ${absent} 条；本次新抓取 ${fetched} 个季度，输出 ${outFile}`);
  if (!covered) console.warn('季度缓存里没有放送星期字段，多半是旧缓存——加 --refresh 重抓后再跑。');
}

async function main() {
  // 先算季度再决定是否建目录：--dry-run 承诺不写任何文件
  const quarters = buildQuarters();
  // 一个季度都不排，说明年份参数有问题（END_YEAR 写成非数字时旧代码会到这里崩在
  // `Cannot read properties of undefined (reading 'start')`）。明确说清楚，别让人猜。
  if (!quarters.length) {
    throw new Error(
      `计划抓取的季度为 0（START_YEAR=${START_YEAR}, END_YEAR=${END_YEAR}）。` +
      '请检查年份参数：END_YEAR 必须是 1990..2100 的整数。',
    );
  }
  const sourceMode = await probeSource(quarters);

  if (DRY) {
    const cached = [];
    const missing = [];
    for (const q of quarters) {
      if (await exists(path.join(buildDir, `${q.key}.json`))) cached.push(q.key);
      else missing.push(q.key);
    }
    console.log(`\n[dry-run] 抓取源：${BASE}（${sourceMode === 'online' ? '在线' : '离线缓存'}）`);
    console.log(`[dry-run] 抓取范围：${START_YEAR}-${END_YEAR}（未来季度已排除），计划 ${quarters.length} 个季度`);
    console.log(`[dry-run] 季度缓存：${cached.length} 完整 / ${missing.length} 缺失`);
    if (missing.length) console.log(`[dry-run] 缺失季度：${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ' …' : ''}`);
    let dataMeta = null;
    try {
      const src = await readFile(outFile, 'utf8');
      const m = src.match(/window\.ANIME_META = (\{.*?\});/);
      if (m) dataMeta = JSON.parse(m[1]);
    } catch {}
    if (dataMeta) {
      const age = Math.floor((Date.now() - new Date(dataMeta.generatedAt).getTime()) / 86400000);
      console.log(`[dry-run] 当前快照：${dataMeta.generatedAt}（${age} 天前），${dataMeta.count} 部`);
      if (age > 120) console.log('[dry-run] 警告：数据快照已超过 120 天');
    }
    console.log('[dry-run] 未写入任何数据文件。');
    return;
  }

  await mkdir(buildDir, { recursive: true });

  const seen = new Set();
  const all = [];
  const emptyQuarters = [];
  let fetched = 0;

  console.log(`计划抓取 ${quarters.length} 个季度（${START_YEAR}-${END_YEAR}）`);

  for (let idx = 0; idx < quarters.length; idx += 1) {
    const quarter = quarters[idx];
    const cacheFile = path.join(buildDir, `${quarter.key}.json`);

    // 缓存读取走 readCache：季度缓存是上一轮进程写的中间产物，可能被中断/手改
    // 截断。裸 JSON.parse 会让整轮直接崩掉，连「用其余缓存离线重建」都做不到。
    // 在线时旧格式裸数组/空数组都按损坏重抓；离线重建时仍读旧格式，保住历史缓存
    let items = (!REFRESH && await exists(cacheFile))
      ? await readCache(cacheFile, { allowLegacy: sourceMode === 'offline' })
      : null;
    if (items) {
      // 命中缓存，无需联网
    } else {
      if (!REFRESH && await exists(cacheFile)) console.warn(`    ${quarter.key} 缓存损坏或为空，改为重新抓取`);
      try {
        const count = await crawlQuarter(quarter);
        items = (await readCache(cacheFile)) || [];
        if (!items.length && count > 0) throw new Error('写入后读取缓存失败');
        fetched += 1;
        console.log(`[${idx + 1}/${quarters.length}] ${quarter.key} 抓取 ${count} 部`);
      } catch (err) {
        console.error(`[${idx + 1}/${quarters.length}] ${quarter.key} 失败：${err.message}`);
        // 刷新失败时退回旧缓存，避免整季度数据丢失（回退路径仍兼容旧格式）
        const oldItems = await readCache(cacheFile, { allowLegacy: true });
        if (oldItems) {
          items = oldItems;
          console.warn(`    ${quarter.key} 使用旧缓存`);
        } else {
          emptyQuarters.push(quarter.key);
          continue;
        }
      }
      await sleep(DELAY_MS);
    }

    for (const item of items) {
      // 缓存可能是旧版本/手改产物：没有合法 id 的条目直接跳过（否则 undefined
      // 会被 seen 当成一个键，把同批后续条目全部当重复吞掉）。
      const id = Number(item && item.i);
      if (!Number.isInteger(id) || id <= 0) continue;
      if (seen.has(id)) continue;
      seen.add(id);
      // 有原始标签时按最新映射重算，调整题材表后无需重新联网抓取
      const tg = item.rt ? genreIdsFromNames(item.rt) : (item.tg || []);
      const { rt, ...rest } = item;
      if (tg.length) rest.tg = tg;
      else delete rest.tg;
      // 空别名数组不落盘：约 1/4 条目没有别名，留着只是一堆 [] 占体积
      if (!Array.isArray(rest.al) || !rest.al.length) delete rest.al;
      // 星期未定（0）同理不落盘：历史季度覆盖率只有 15%–83%，留着全是 0
      if (!rest.w) delete rest.w;
      all.push(rest);
    }
  }

  if (oddWeekdays.count) {
    console.warn(`放送星期非标准值 ${oddWeekdays.count} 条已按「星期未定」处理，示例：${[...oddWeekdays.samples].join(' / ')}`);
  }

  // 有季度抓取失败又没有旧缓存时，宁可中止也不要写出缩水快照（check-data 只看单条合法性，看不出总量骤降）
  if (emptyQuarters.length) {
    throw new Error(
      `有 ${emptyQuarters.length} 个季度既抓取失败也无缓存：${emptyQuarters.slice(0, 8).join(', ')}` +
      `${emptyQuarters.length > 8 ? ' …' : ''}\n已中止写入，现有快照保持不变。请恢复网络后重跑。`,
    );
  }

  if (KEEP_EXISTING) {
    await keepExisting(all, fetched);
    return;
  }

  // 缩水保护：季度抓取不完整、镜像分页截断都会让合并结果变小，而写完即覆盖主库，
  // check-data 只验单条合法性、看不出总量骤降。写盘前拿现有 ANIME_META.count 做基线：
  // 本次不足现有 90% 默认拒写（退出码非 0），确认要接受（如刻意清理）时加 --allow-shrink 放行。
  const prevCount = await readExistingCount();
  if (isShrink(all.length, prevCount)) {
    const drop = ((prevCount - all.length) / prevCount * 100).toFixed(1);
    if (!ALLOW_SHRINK) {
      console.error(`[缩水保护] 本次合并 ${all.length} 部，现有 ${prevCount} 部，减少 ${drop}%（阈值 10%）。`);
      console.error('已拒绝写入 data/anime-data.js，现有快照保持不变。');
      console.error('若确认这是预期结果，请加 --allow-shrink 重跑。');
      process.exitCode = 1;
      return;
    }
    console.warn(`[缩水保护] 已放行 ${prevCount} → ${all.length}（-${drop}%），因为指定了 --allow-shrink`);
  }

  all.sort((a, b) => (a.d < b.d ? 1 : a.d > b.d ? -1 : 0));

  const meta = {
    generatedAt: new Date().toISOString(),
    startYear: START_YEAR,
    endYear: END_YEAR,
    count: all.length,
  };

  const content = `// 由 scripts/fetch-bangumi.mjs 生成，请勿手动修改\nwindow.ANIME_META = ${JSON.stringify(meta)};\nwindow.ANIME_DATA = ${JSON.stringify(all)};\n`;
  // 主库与 lite 各自原子替换：中断时最多是「主库新、lite 旧」（check-data 会报），
  // 不会出现半截 JSON 让整站不可用。
  await writeAtomic(outFile, content);
  // 同步刷新首屏轻量数据，避免 fetch 后 lite 过期
  await buildLite();

  console.log(`完成：本次新抓取 ${fetched} 个季度，共 ${all.length} 部，输出 ${outFile}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
