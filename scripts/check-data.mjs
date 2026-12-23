// 数据质量校验：重复 ID、非法日期、评分/话数越界、缺失标题
// 用法：node scripts/check-data.mjs
// 退出码 0 表示数据干净，1 表示存在问题

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { assertFlags } from './args.mjs';
import { GENRES } from './genres.mjs';
import { liteRows } from './build-lite.mjs';
import { isRealDate } from './lib/data-kit.mjs';


// 参数校验先于一切：拼错的开关不能被当成「没传」（见 scripts/args.mjs）
assertFlags({});
const ROOT = path.resolve(import.meta.dirname, '..');
const raw = await readFile(path.join(ROOT, 'data', 'anime-data.js'), 'utf8');
const match = raw.match(/window\.ANIME_DATA\s*=\s*(\[[\s\S]*\]);?/);
if (!match) {
  console.error('未找到 window.ANIME_DATA');
  process.exit(1);
}
const data = JSON.parse(match[1]);
const metaMatch = raw.match(/window\.ANIME_META\s*=\s*(\{[\s\S]*?\});/);
const meta = metaMatch ? JSON.parse(metaMatch[1]) : null;

const GENRE_IDS = new Set(GENRES.map((g) => g.id));

// isRealDate 来自 ./lib/data-kit.mjs（与 fetch-bangumi 同口径，单一真源）

const label = {
  duplicate: '重复 ID',
  date: '非法日期',
  score: '评分越界',
  eps: '话数异常',
  title: '缺少标题',
  id: '非法 ID',
  genre: '题材字段异常',
  leak: '缓存字段泄漏',
  alias: '别名字段异常',
  weekday: '放送星期异常',
  lite: '首屏数据与全库不一致',
  meta: 'META 与数据不一致',
  coverage: '数据总量与覆盖率不足',
};
const issues = {
  duplicate: [], date: [], score: [], eps: [], title: [], id: [], genre: [], leak: [], alias: [], weekday: [], lite: [], meta: [], coverage: [],
};
const seen = new Map();

data.forEach((x, idx) => {
  const id = Number(x.i);
  if (!Number.isInteger(id) || id <= 0) issues.id.push(`${idx}:${x.i}`);
  if (seen.has(String(x.i))) issues.duplicate.push(`${x.i}（#${seen.get(String(x.i))} 与 #${idx}）`);
  else seen.set(String(x.i), idx);
  const d = String(x.d || '');
  if (d && !isRealDate(d)) issues.date.push(`${x.i}:${d}`);
  if (x.s != null && (Number(x.s) < 0 || Number(x.s) > 10)) issues.score.push(`${x.i}:${x.s}`);
  if (x.e != null && (!Number.isInteger(Number(x.e)) || Number(x.e) < 0)) issues.eps.push(`${x.i}:${x.e}`);
  if (!String(x.cn || '').trim() && !String(x.n || '').trim()) issues.title.push(String(x.i));
  if (x.rt) issues.leak.push(String(x.i));
  // 别名：有就必须是非空字符串数组，且不能与主名重复、不能重复自己、不能有单字符垃圾。
  // 这些不是洁癖——别名会直接参与搜索匹配，脏数据会制造大范围误命中。
  if (x.al != null) {
    if (!Array.isArray(x.al) || !x.al.length) {
      issues.alias.push(`${x.i}:${JSON.stringify(x.al)}`);
    } else {
      const bad = x.al.filter((a) => typeof a !== 'string' || !a.trim() || a.trim().length < 2);
      if (bad.length) issues.alias.push(`${x.i}:非法项${JSON.stringify(bad).slice(0, 40)}`);
      const lower = x.al.map((a) => String(a).toLowerCase());
      if (new Set(lower).size !== lower.length) issues.alias.push(`${x.i}:重复`);
      const main = new Set([String(x.n || '').trim(), String(x.cn || '').trim()].filter(Boolean));
      if (x.al.some((a) => main.has(String(a).trim()))) issues.alias.push(`${x.i}:与主名重复`);
    }
  }
  // 放送星期：只有 1..7（周一..周日）合法，字段缺失表示「星期未定」。
  // 非标准值（每天、一格多个星期）在抓取阶段就已被归一成缺失，这里只防手改/旧缓存漏网。
  if (x.w != null && (!Number.isInteger(x.w) || x.w < 1 || x.w > 7)) {
    issues.weekday.push(`${x.i}:${JSON.stringify(x.w)}`);
  }
  if (x.tg != null) {
    if (!Array.isArray(x.tg) || !x.tg.length) {
      issues.genre.push(`${x.i}:${JSON.stringify(x.tg)}`);
    } else {
      const bad = x.tg.filter((g) => !GENRE_IDS.has(g));
      if (bad.length) issues.genre.push(`${x.i}:${bad.join('/')}`);
      if (new Set(x.tg).size !== x.tg.length) issues.genre.push(`${x.i}:重复`);
    }
  }
});

// ---- META 与条目本身必须对得上 ----
// count 与 startYear / endYear 不是装饰：年份胶囊的范围直接取自这两个年份
// （applyStateMap 只接受 startYear..endYear 之间的 y），count 则出现在「共 N 部」
// 一类文案里。v1.6.36 那次的现场就是 META.count 写着 10438、界面实际 10437——
// 数据被删过一条而 META 没跟着变，这类漂移在逐条校验里完全看不见。
if (meta) {
  if (Number(meta.count) !== data.length) {
    issues.meta.push(`count=${meta.count} ≠ 条目数 ${data.length}`);
  }
  const years = data.map((x) => Number(String(x.d || '').slice(0, 4))).filter((y) => y > 0);
  if (years.length) {
    const minY = Math.min(...years);
    const maxY = Math.max(...years);
    if (Number(meta.startYear) !== minY) issues.meta.push(`startYear=${meta.startYear} ≠ 最早条目 ${minY}`);
    if (Number(meta.endYear) !== maxY) issues.meta.push(`endYear=${meta.endYear} ≠ 最新条目 ${maxY}`);
    const outside = years.filter((y) => y < Number(meta.startYear) || y > Number(meta.endYear)).length;
    if (outside) issues.meta.push(`${outside} 条日期在 startYear..endYear 之外`);
  }
}

// ---- 首屏轻量数据：必须就是全库按「最新一年」切出来的同一份内容 ----
// 以前这里只校验全库，lite 漂了没有任何门禁：漏跑 build-lite、抓取中断、手改全库，
// 线上表现是「首屏少一批番、指向新番的深链打不开」，而且要等全库补齐才自愈——
// 看起来像网络慢，实际是两份数据对不上。规则本身取自 build-lite（单一来源）。
try {
  if (!meta) throw new Error('全库缺 ANIME_META');
  const liteRaw = await readFile(path.join(ROOT, 'data', 'anime-lite.js'), 'utf8');
  const liteMetaMatch = liteRaw.match(/window\.ANIME_META\s*=\s*(\{[\s\S]*?\});/);
  const liteStart = liteRaw.indexOf('[', liteRaw.indexOf('window.ANIME_DATA'));
  const liteClose = liteRaw.lastIndexOf(']');
  if (!/window\.ANIME_LITE\s*=\s*true/.test(liteRaw)) throw new Error('缺少 window.ANIME_LITE 标记');
  if (!liteMetaMatch || liteStart < 0 || liteClose < 0) throw new Error('无法解析 data/anime-lite.js');
  const liteMeta = JSON.parse(liteMetaMatch[1]);
  const lite = JSON.parse(liteRaw.slice(liteStart, liteClose + 1));
  const expected = liteRows(data, meta.endYear);
  const metaDiff = ['generatedAt', 'startYear', 'endYear', 'count'].filter((k) => liteMeta[k] !== meta[k]);
  if (metaDiff.length) {
    issues.lite.push(`META 与全库不一致：${metaDiff.map((k) => `${k}=${liteMeta[k]}≠${meta[k]}`).join('，')}`);
  }
  const liteIds = new Set(lite.map((x) => String(x.i)));
  const expById = new Map(expected.map((x) => [String(x.i), x]));
  const missing = expected.filter((x) => !liteIds.has(String(x.i)));
  const extra = lite.filter((x) => !expById.has(String(x.i)));
  if (missing.length) {
    issues.lite.push(`少 ${missing.length} 条（示例 ${missing.slice(0, 3).map((x) => x.i).join(',')}）`);
  }
  if (extra.length) {
    issues.lite.push(`多 ${extra.length} 条（示例 ${extra.slice(0, 3).map((x) => x.i).join(',')}）`);
  }
  const drift = [];
  lite.forEach((x) => {
    const e = expById.get(String(x.i));
    if (e && JSON.stringify(e) !== JSON.stringify(x)) drift.push(String(x.i));
  });
  if (drift.length) {
    issues.lite.push(`字段与全库不一致 ${drift.length} 条（示例 ${drift.slice(0, 3).join(',')}）`);
  }
} catch (e) {
  issues.lite.push(`无法核对首屏数据：${e.message}`);
}

// ---- 总量与覆盖率底线：防骤降，不追求完美 ----
// 逐条校验全过也可能是「大片缓存丢失但条数还在」的假象；空库还会让覆盖率分母为 0 输出 NaN%。
// 分母为 0 时一律按 0 处理，不能因此退出 0。
const rate = (n) => (data.length ? n / data.length : 0);
const pct = (n) => `${(rate(n) * 100).toFixed(1)}%`;
const MIN_ROWS = 10000;
if (data.length < MIN_ROWS) issues.coverage.push(`条目总数 ${data.length} < ${MIN_ROWS}`);

const withGenre = data.filter((x) => Array.isArray(x.tg) && x.tg.length).length;
const genreCounts = {};
data.forEach((x) => (x.tg || []).forEach((g) => { genreCounts[g] = (genreCounts[g] || 0) + 1; }));
const dist = GENRES.filter((g) => genreCounts[g.id])
  .map((g) => `${g.label} ${genreCounts[g.id]}`).join(' · ');
// 放送星期覆盖率随年份衰减（2026 季度 83% → 1990 季度 15%），七栏番组表靠它成立。
const weekdayDist = [1, 2, 3, 4, 5, 6, 7].map((d) => data.filter((x) => x.w === d).length);
const withWeekday = weekdayDist.reduce((n, c) => n + c, 0);
// 当前水位：题材 50.7%、放送星期 33.7%。阈值略低于当前值，只拦字段大面积丢失的整列塌方，
// 正常波动不误伤；阈值刻意不设高，避免把「提升覆盖率」混进校验门禁。
const floors = [
  ['题材', rate(withGenre), 0.45],
  ['放送星期', rate(withWeekday), 0.28],
];
floors.forEach(([name, r, min]) => {
  if (r < min) issues.coverage.push(`${name} 覆盖率 ${(r * 100).toFixed(1)}% < ${(min * 100).toFixed(0)}%`);
});

const total = Object.values(issues).reduce((n, arr) => n + arr.length, 0);
Object.keys(issues).forEach((key) => {
  const arr = issues[key];
  if (arr.length) console.log(`FAIL ${label[key]}：${arr.length} 条，示例 ${arr.slice(0, 5).join(', ')}`);
});

console.log(`题材覆盖：${withGenre}/${data.length}（${pct(withGenre)}）`);
console.log(`题材分布：${dist || '无'}`);
console.log(`放送星期覆盖：${withWeekday}/${data.length}（${pct(withWeekday)}）；周一至周日 ${weekdayDist.join(' / ')}`);
console.log(`条目总数：${data.length}；问题总数：${total}`);
process.exit(total ? 1 : 0);
