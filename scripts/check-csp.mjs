// CSP 内联脚本哈希门禁（index.html 的 meta Content-Security-Policy）。
//
// 为什么需要：index.html 是单文件内联 PWA，主逻辑本身就是内联 <script>，所以 script-src
// 不能简单删掉 'unsafe-inline'——删了主脚本直接不执行。正确做法是给每个内联 <script>
// 配 'sha256-<base64>'。代价是：内联脚本只要改一个字符（哪怕只动注释），哈希就失效，
// 而浏览器只在控制台报一句 Refused to execute inline script，页面功能整片静默消失。
// 这个门禁把「哈希对不上」变成硬失败；`--write` 重新计算并写回 meta。
//
// 哈希口径必须与浏览器一致，否则算出来的值永远对不上：
//   · 取 <script> 与 </script> 之间的**原文**（script 是 raw text，实体不解码）；
//   · HTML 解析器预处理输入流时把 CRLF / 单独 CR 归一为 LF——仓库是 CRLF 检出，
//     不归一就永远 FAIL（实测两套哈希完全不同）；
//   · 对归一后的文本取 UTF-8 字节做 SHA-256，再 base64。
//
// 顺带守两条：meta 的 script-src 里不允许再有 'unsafe-inline'；文件里不允许出现内联事件
// 属性（onerror=… 之类）——去掉 'unsafe-inline' 后它们会被浏览器直接拦截且不报错，
// 只表现为「封面兜底悄悄失效」。

import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertFlags } from './args.mjs';

assertFlags({ flags: ['--write'] });

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = path.join(ROOT, 'index.html');
const WRITE = process.argv.includes('--write');

const META_RE = /<meta\s+http-equiv\s*=\s*(["'])Content-Security-Policy\1\s+content\s*=\s*(["'])([\s\S]*?)\2\s*\/?>/i;
const SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
// 内联事件属性：on<name>=值。值可以带引号，也可以不带（`onerror=alert(1)`）——两种写法都会被
// CSP 拦掉，门禁两种都要抓到（2026-12-12 审查：原正则只认带引号的值，无引号写法可绕过门禁）。
// `s.onload = function` 这类属性赋值前面是点号，不会命中；
// 纯注释行（//、/*、* 开头）在收集时整行跳过，避免说明文字造成假失败。
const HANDLER_RE = /[\s"'`]on[a-z]{2,}\s*=\s*(?:["']|[^\s>])/g;
const HASH_TOKEN_RE = /^'sha256-[A-Za-z0-9+/=]+'$/;
const UNSAFE_INLINE_RE = /^'unsafe-inline'$/i;
const SELF_RE = /^'self'$/i;

function sha256OfInlineScript(body) {
  const normalized = body.replace(/\r\n?/g, '\n');
  return {
    hash: 'sha256-' + createHash('sha256').update(Buffer.from(normalized, 'utf8')).digest('base64'),
    bytes: Buffer.byteLength(normalized, 'utf8'),
  };
}

function collect(src) {
  const meta = META_RE.exec(src);
  if (!meta) return { fatal: 'index.html 里找不到 meta Content-Security-Policy' };
  const content = meta[3];
  const directives = content.split(';').map((d) => d.trim()).filter(Boolean);
  const scriptSrc = directives.find((d) => /^script-src\b/i.test(d));
  if (!scriptSrc) return { fatal: 'CSP 里没有 script-src 指令' };
  const tokens = scriptSrc.split(/\s+/).slice(1);

  const inline = [];
  const external = [];
  SCRIPT_RE.lastIndex = 0;
  let m;
  while ((m = SCRIPT_RE.exec(src))) {
    const line = src.slice(0, m.index).split('\n').length;
    const attrs = (m[1] || '').trim();
    if (/\bsrc\s*=/i.test(attrs)) {
      external.push({ line, attrs });
      continue;
    }
    inline.push({ line, ...sha256OfInlineScript(m[2] || '') });
  }

  const handlers = [];
  src.split('\n').forEach((text, i) => {
    if (/^\s*(\/\/|\*|\/\*)/.test(text)) return;
    const re = new RegExp(HANDLER_RE.source, 'g');
    let hit;
    while ((hit = re.exec(text))) handlers.push(`L${i + 1}: ${hit[0].trim()}`);
  });

  return { meta, content, directives, scriptSrc, tokens, inline, external, handlers };
}

function verify(c) {
  if (c.fatal) return [c.fatal];
  const errors = [];
  const hashTokens = c.tokens.filter((t) => HASH_TOKEN_RE.test(t)).map((t) => t.slice(1, -1));
  if (c.tokens.some((t) => UNSAFE_INLINE_RE.test(t))) {
    errors.push("script-src 仍含 'unsafe-inline'——去掉后必须改用内联脚本哈希");
  }
  // 守卫：解析不到内联脚本时下面全是空跑，会「0 === 0」式假绿。
  if (!c.inline.length) errors.push('没有解析到任何内联 <script>——门禁会空跑，请检查提取正则');

  const wanted = new Set(c.inline.map((s) => s.hash));
  for (const s of c.inline) {
    if (!hashTokens.includes(s.hash)) {
      errors.push(`L${s.line} 的内联 <script> 哈希不在 CSP 里：'${s.hash}'（改过内联脚本就跑 npm run check-csp -- --write）`);
    }
  }
  for (const h of hashTokens) {
    if (!wanted.has(h)) errors.push(`CSP 里的 '${h}' 没有对应的内联 <script>（多余/过期哈希）`);
  }
  if (c.handlers.length) {
    errors.push(`仍有内联事件属性（去掉 'unsafe-inline' 后会被浏览器拦截）：${c.handlers.join('；')}`);
  }
  return errors;
}

let src = await readFile(HTML, 'utf8');
let c = collect(src);
if (c.fatal) {
  console.error('✗ ' + c.fatal);
  process.exit(1);
}

if (WRITE) {
  const kept = c.tokens.filter((t) => !/^'sha256-/i.test(t) && !UNSAFE_INLINE_RE.test(t));
  const selfAt = kept.findIndex((t) => SELF_RE.test(t));
  const at = selfAt >= 0 ? selfAt + 1 : 0;
  const next = [
    ...kept.slice(0, at),
    ...c.inline.map((s) => `'${s.hash}'`),
    ...kept.slice(at),
  ];
  const newDirective = ['script-src', ...next].join(' ');
  const newContent = c.directives.map((d) => (d === c.scriptSrc ? newDirective : d)).join('; ');
  const newTag = c.meta[0].replace(c.content, () => newContent);
  const newSrc = src.replace(c.meta[0], () => newTag);
  await writeFile(HTML, newSrc, 'utf8');
  src = newSrc;
  c = collect(src);
  console.log(`已写回 ${path.relative(ROOT, HTML)}：${newDirective}`);
}

const errors = verify(c);
console.log('CSP 内联脚本哈希门禁 · index.html');
for (const s of c.inline) console.log(`  · L${s.line} 内联 <script> ${s.bytes} 字节 → '${s.hash}'`);
for (const s of c.external) console.log(`  · L${s.line} 外链 <script ${s.attrs}>（不需要哈希）`);
console.log(`  · script-src：${c.scriptSrc}`);
console.log(`  · 内联事件属性：${c.handlers.length} 处`);

if (errors.length) {
  for (const e of errors) console.error('  ✗ ' + e);
  console.error(`\n结果：${errors.length} 项不一致`);
  process.exit(1);
}
console.log(`\n结果：${c.inline.length} 个内联脚本哈希与 CSP 一致，0 处内联事件属性`);
