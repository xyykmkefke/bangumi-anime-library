// 本地静态服务器：供浏览器端脚本（verify / views / invariants / multi-tab /
// loading-search / contrast-audit / perf-baseline）共用。
// 以前每个脚本各抄一份「MIME 表 + 路径穿越防护 + no-store」，随后就漂移了：
// perf-baseline 少了 no-store、扩展名没转小写（`.PNG` 会变成 application/octet-stream），
// loading-search 为了延迟全库数据又整份复制了一遍。差异现在用选项表达。
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * 启动本地静态服务器。
 * @param {string} root 站点根目录
 * @param {number} port 端口（固定 127.0.0.1）
 * @param {{ before?: (reqUrl: URL, res: import('node:http').ServerResponse) => boolean|Promise<boolean>, delay?: (pathname: string) => Promise<void>|void }} [opts]
 *   before：特殊路由（返回 true 表示已处理，不再读文件）
 *   delay：读文件前的等待（用于制造「资源很慢」的场景）
 */
export function startStaticServer(root, port, opts = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url, 'http://localhost');
      let pathname = decodeURIComponent(reqUrl.pathname);
      if (opts.before && (await opts.before(reqUrl, res))) return;
      if (pathname === '/') pathname = '/index.html';
      const file = path.join(root, pathname);
      const rel = path.relative(root, file);
      if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('forbidden');
      if (opts.delay) await opts.delay(pathname);
      const data = await readFile(file);
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      res.end(data);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}
