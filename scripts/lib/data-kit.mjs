// 五仓数据层共享纯函数（单一真源）。
//
// 使用方式：本文件是 canonical source。每个业务仓内保留一份逐字节副本
// scripts/lib/data-kit.mjs，由 sync.mjs 同步；业务脚本只 import 仓内副本，
// 从而保持各仓 CI 的独立 checkout（单仓 clone 不依赖同级目录）。
//
// 口径约定见 frontend-opt/DOC-CONVENTIONS.md §数据层口径约定。
// 修改本文件后必须运行 node sync.mjs 把副本推到五仓，并重跑各仓回归。

import { writeFile, rename, unlink, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

/**
 * 校验 YYYY-MM-DD 是否为真实日历日（拒绝 2024-02-31 这类格式合法但不存在的值）。
 * 用 UTC 往返比较确认年月日确实存在，不受本地时区影响。
 */
export function isRealDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s ?? ''));
  if (!m) return false;
  return isRealDateParts(Number(m[1]), Number(m[2]), Number(m[3]));
}

/** isRealDate 的分段参数版本（供已解析出年/月/日的调用方使用）。 */
export function isRealDateParts(y, mo, day) {
  const dt = new Date(Date.UTC(y, mo - 1, day));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === day;
}

/**
 * 原子写：同目录临时文件 + rename；临时名带 pid + UUID，避免并发/崩溃残留互撞。
 * 失败时尽力清理临时文件（LN 口径，优于不清理的变体）。
 */
export async function writeFileAtomic(file, content, encoding = 'utf8') {
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(tmp, content, encoding);
    await rename(tmp, file);
  } catch (err) {
    try { await unlink(tmp); } catch { /* 临时文件可能根本没建出来 */ }
    throw err;
  }
}

/**
 * 内容未变（忽略 generatedAt 字段）时沿用旧时间戳，避免零变更也刷新缓存版本。
 * tsRe 默认匹配 JSON 里的 "generatedAt":"..."。
 */
export async function writeFileAtomicStable(file, text, tsRe = /"generatedAt":"[^"]*"/) {
  const mask = (s) => s.replace(tsRe, '"generatedAt":"<ts>"');
  try {
    const prev = await readFile(file, 'utf8');
    if (mask(prev) === mask(text)) {
      const m = prev.match(tsRe);
      if (m) return writeFileAtomic(file, text.replace(tsRe, m[0]));
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  return writeFileAtomic(file, text);
}

/**
 * 从 `window.<name> = <array|object>;` 文本中解析出值（括号配平，字符串内括号不计数）。
 * 变量名有边界校验，避免 GL_VNDB 命中 GL_VNDB_EXTRA；赋值后必须紧跟分号。
 * 解析失败抛错，不返回 null——把坏文件当首次构建会整包覆盖历史数据。
 */
export function parseWindow(raw, name) {
  const marker = 'window.' + name;
  let at = -1;
  let from = 0;
  while (true) {
    const hit = raw.indexOf(marker, from);
    if (hit < 0) break;
    const next = raw[hit + marker.length] || '';
    if (!/[A-Za-z0-9_$]/.test(next)) { at = hit; break; }
    from = hit + marker.length;
  }
  if (at < 0) throw new Error('未找到 ' + name);
  const eq = raw.indexOf('=', at + marker.length);
  if (eq < 0) throw new Error('未找到 ' + name + ' 的赋值');
  let i = eq + 1;
  while (i < raw.length && /\s/.test(raw[i])) i += 1;
  const open = raw[i];
  if (open !== '[' && open !== '{') throw new Error(name + ' 不是数组或对象');
  const close = open === '[' ? ']' : '}';
  let depth = 0;
  let inStr = false;
  let quote = '';
  let esc = false;
  for (let j = i; j < raw.length; j += 1) {
    const c = raw[j];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (c === quote) inStr = false;
      continue;
    }
    if (c === '"' || c === "'") { inStr = true; quote = c; continue; }
    if (c === open) depth += 1;
    else if (c === close) {
      depth -= 1;
      if (depth === 0) {
        if (!/^\s*;/.test(raw.slice(j + 1))) throw new Error(name + ' 结尾缺少分号');
        return JSON.parse(raw.slice(i, j + 1));
      }
    }
  }
  throw new Error(name + ' 括号不闭合');
}

/** 读 window 数据文件：不存在返回 null，存在但坏则抛错（与 LN readWindowJsonStrict 同口径）。 */
export async function readWindowVar(file, name) {
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  return parseWindow(raw, name);
}
