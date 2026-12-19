// 自动把 README 里「随数据刷新的统计数字」对齐到当前数据（治本：数据刷新后不再静默漂移）。
// 数据口径与 check-data.mjs 完全一致（同一套 window.ANIME_DATA / ANIME_META 解析）。
// 只回写「当前状态」行；历史 changelog / 版本叙述里的旧数字一律不动。
// 用法：node scripts/sync-readme-stats.mjs [--dry]
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assertFlags } from './args.mjs';

// 参数校验先于一切：拼错的开关不能被当成「没传」（见 scripts/args.mjs）。
// 否则 `--dr`（少个 y）会被当成不带 --dry，脚本会直接写回 README.md。
assertFlags({ flags: ['--dry'] });
const ROOT = path.resolve(import.meta.dirname, '..');
const dry = process.argv.includes('--dry');

const raw = await readFile(path.join(ROOT, 'data', 'anime-data.js'), 'utf8');
const dataMatch = raw.match(/window\.ANIME_DATA\s*=\s*(\[[\s\S]*\]);?/);
if (!dataMatch) {
  console.error('未找到 window.ANIME_DATA');
  process.exit(1);
}
const data = JSON.parse(dataMatch[1]);
const metaMatch = raw.match(/window\.ANIME_META\s*=\s*(\{[\s\S]*?\});/);
const meta = metaMatch ? JSON.parse(metaMatch[1]) : null;

// 年份范围与 check-data.mjs 同口径：优先用 META，缺失时退回按条目日期统计。
const years = data.map((x) => Number(String(x.d || '').slice(0, 4))).filter((y) => y > 0);
const facts = {
  count: data.length,
  startYear: meta && meta.startYear != null ? Number(meta.startYear) : Math.min(...years),
  endYear: meta && meta.endYear != null ? Number(meta.endYear) : Math.max(...years),
};
let aliasTotal = 0;
data.forEach((x) => { if (Array.isArray(x.al)) aliasTotal += x.al.length; });

let md = await readFile(path.join(ROOT, 'README.md'), 'utf8');
const log = [];
function sub(re, to, name) {
  const m = md.match(re);
  if (!m) return;
  const next = md.replace(re, to);
  if (next === md) return; // 幂等：已是当前值，无改动
  md = next;
  const after = md.match(re);
  log.push(`${name}: 「${m[0]}」 → 「${after ? after[0] : ''}」`);
}

// 当前状态行（唯一随数据刷新漂移的数字）：数据文件的条目总数与年份范围。
// 锚定「数据文件：`data/anime-data.js`（约 … 部，YYYY–YYYY）」整段；
// 历史 changelog（如 v1.6.24 / v1.6.65 / v1.6.36 里的「10438」）没有该前缀，天然不会被命中。
sub(
  /(数据文件：`data\/anime-data\.js`（约 )\d+( 部，)\d{4}([–—-])\d{4}(）)/,
  `$1${facts.count}$2${facts.startYear}$3${facts.endYear}$4`,
  'README 数据文件行',
);

const tag = dry ? 'DRY' : 'SYNC';
console.log(`\n[${tag}] 当前数据口径：${facts.count} 部，${facts.startYear}–${facts.endYear}；别名 ${aliasTotal} 个`);
console.log('  （别名 / 体积等历史数字仅见于版本 changelog，按约定不自动回写）');
console.log(`共拟修改 ${log.length} 处：`);
log.forEach((l) => console.log('  ' + l));
if (!log.length) console.log('  （无改动，README 已是最新）');
if (!dry && log.length) {
  await writeFile(path.join(ROOT, 'README.md'), md);
  console.log('已写回 README.md');
}