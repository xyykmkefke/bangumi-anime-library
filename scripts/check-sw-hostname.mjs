// 静态断言：sw.js 的 jsDelivr 分支必须精确匹配主机名。
// 背景：indexOf('jsdelivr.net') 会命中 notjsdelivr.net、jsdelivr.net.evil.tld；
// 而该分支位于同源校验之前且会写缓存，属潜在缓存投毒面。
// 期望写法：url.hostname === 'cdn.jsdelivr.net' || url.hostname.endsWith('.jsdelivr.net')
// 用法：node scripts/check-sw-hostname.mjs（纯静态，无需浏览器/网络）

import { readFile } from 'node:fs/promises';
import path from 'node:path';

const file = path.join(path.resolve(import.meta.dirname, '..'), 'sw.js');
const src = await readFile(file, 'utf8');
const failures = [];

// 1) 旧的可投毒写法必须消失（防止回退）
if (/hostname\s*\.\s*indexOf\s*\(\s*['"]jsdelivr\.net['"]\s*\)/.test(src)) {
  failures.push("仍存在 hostname.indexOf('jsdelivr.net') 的模糊匹配形式");
}

// 2) 精确匹配 + 子域匹配必须同时存在，且组合在同一条 if 条件里
const exact = /url\.hostname\s*===\s*['"]cdn\.jsdelivr\.net['"]/;
const suffix = /url\.hostname\.endsWith\(\s*['"]\.jsdelivr\.net['"]\s*\)/;
if (!exact.test(src)) failures.push("缺少精确匹配 url.hostname === 'cdn.jsdelivr.net'");
if (!suffix.test(src)) failures.push("缺少子域匹配 url.hostname.endsWith('.jsdelivr.net')");
const combined = new RegExp(
  String.raw`if\s*\(\s*url\.hostname\s*===\s*['"]cdn\.jsdelivr\.net['"]\s*\|\|\s*`
  + String.raw`url\.hostname\.endsWith\(\s*['"]\.jsdelivr\.net['"]\s*\)\s*\)`,
);
if (!combined.test(src)) {
  failures.push('精确匹配与子域匹配未组合在同一条 if 条件里（应为 === || endsWith）');
}

if (failures.length) {
  console.error('FAIL sw.js 主机名匹配：');
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("PASS sw.js：jsDelivr 分支为精确匹配 + 子域匹配，且无 indexOf('jsdelivr.net') 模糊形式");