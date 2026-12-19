// 薄包装：复用 pwa-kit 的通用 CSP 内联脚本哈希门禁（../.pwa-kit/check-csp.mjs）。
// 用法：node scripts/check-csp.mjs [--write]
import path from 'node:path';
import { checkCsp } from '../.pwa-kit/check-csp.mjs';

const write = process.argv.includes('--write');
const res = await checkCsp({
  root: path.resolve(import.meta.dirname, '..'),
  file: 'index.html',
  write,
});

if (res.fatal) {
  console.error('FAIL ' + res.fatal);
  process.exit(1);
}
if (res.fails.length) {
  console.error('FAIL ' + res.fails.join('；'));
  if (!write) process.exit(1);
} else {
  console.log(`OK 内联脚本 ${res.inlineCount} 个，CSP 哈希 ${res.cspHashes.length} 条`);
}