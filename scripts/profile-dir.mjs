// 浏览器 profile / 工具临时目录一律落在项目内 .loop/tmp。
// 以前每个脚本用 os.tmpdir() 建 profile：一次运行就在系统临时目录留几十 MB，
// 脚本被 Ctrl-C 或 taskkill 掐断时还会永久留下（实测 %TEMP% 里积了 275 个 anime-* 目录）。
// .loop 已 gitignore，profile 跟着项目走、跟着项目删，不污染系统目录。
// doctor 有一条检查兜底：scripts/ 里不允许再出现 tmpdir(。
import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function profileDir(name) {
  const parent = path.join(ROOT, '.loop', 'tmp');
  mkdirSync(parent, { recursive: true });
  return path.join(parent, name);
}

// 杀掉本次脚本启动的整个浏览器进程树。
//
// 为什么不能只 taskkill /PID child.pid /T：
//   Edge 首次用新的 --user-data-dir 启动时，spawn 出来的可能只是 launcher，
//   它拉起真正的 browser 进程后自己就退了。child.pid 一旦失效，`/T` 无从展开子树，
//   一个子进程都杀不到 —— 但 taskkill 仍返回 0，从外部看像「已经处理过了」。
//   现象是 profile 一直被占、rm 抛 EBUSY，脚本里被 catch 吞掉，目录就留在磁盘上。
//
// 兜底判据：命令行里含本轮 profile 的**目录名**。不依赖父子关系，也不依赖 pid 存活。
// 用 PowerShell 而非 wmic：新版 Windows 已移除 wmic。
export function killBrowserTree(child, profile) {
  if (process.platform !== 'win32') {
    try { child && child.kill('SIGTERM'); } catch (e) { /* 已退出 */ }
    return;
  }
  if (child && child.pid) {
    try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (e) { /* 已退出 */ }
  }
  const tag = path.basename(profile);
  const ps = [
    "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\"",
    `| Where-Object { $_.CommandLine -like '*${tag}*' }`,
    '| ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop } catch {} }',
  ].join(' ');
  try {
    spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore' });
  } catch (e) { /* PowerShell 不可用时尽力而为 */ }
}

// 收尾：先杀进程树再删目录；Windows 上句柄释放有延迟，重试几次
export async function disposeProfile(profile, child) {
  killBrowserTree(child, profile);
  for (let i = 0; i < 6; i += 1) {
    try { await rm(profile, { recursive: true, force: true }); return true; } catch (e) {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  return false;
}
