// 由完整数据生成首屏轻量数据：只保留最新一年，其余年份在首屏后异步加载
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeFileAtomic } from './lib/data-kit.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

// 首屏数据 = 全库中「最新一年」的条目。这条规则以前只活在本文件里，
// check-data 现在也用它核对磁盘上的 anime-lite.js —— 单一来源，避免两处各写一遍再漂移。
export function liteRows(all, endYear) {
  const y = String(endYear);
  return all.filter((x) => x.d && String(x.d).slice(0, 4) === y);
}

export async function buildLite() {
  const fullFile = path.join(ROOT, 'data', 'anime-data.js');
  const src = await readFile(fullFile, 'utf8');
  const metaMatch = src.match(/window\.ANIME_META\s*=\s*(\{[\s\S]*?\});/);
  const start = src.indexOf('window.ANIME_DATA');
  const open = src.indexOf('[', start);
  const close = src.lastIndexOf(']');
  if (!metaMatch || start < 0 || open < 0 || close < 0) {
    throw new Error('无法解析 data/anime-data.js');
  }
  const meta = JSON.parse(metaMatch[1]);
  const all = JSON.parse(src.slice(open, close + 1));
  const lite = liteRows(all, meta.endYear);
  const content = '// 由 scripts/build-lite.mjs 生成，请勿手动修改\n' +
    `window.ANIME_META = ${JSON.stringify(meta)};\n` +
    'window.ANIME_LITE = true;\n' +
    `window.ANIME_DATA = ${JSON.stringify(lite)};\n`;
  // 原子替换：lite 与主库同一次 fetch 里先后写，中断时不能留下半截首屏数据。
  // writeFileAtomic 来自 ./lib/data-kit.mjs（单一真源，含失败清理）
  const liteFile = path.join(ROOT, 'data', 'anime-lite.js');
  await writeFileAtomic(liteFile, content, 'utf8');
  return { total: all.length, lite: lite.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await buildLite();
  console.log(`已生成 data/anime-lite.js：${result.lite}/${result.total} 部`);
}
