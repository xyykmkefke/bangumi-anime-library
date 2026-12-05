// 跨仓浏览器互斥锁：只用一个本机端口做信号，不落盘（不违反"不写工作区外"）。
// 背景：番剧 / galgame / 轻小说 三仓的验收脚本各自 spawn headless Edge，单次 0.2-0.8GB；
// 三条自动化相位只差 4 分钟、单次 verify 要几分钟，边缘必然重叠，实测三并发 = 1.43GB。
// 这里让"同一时刻只有一轮验收能用浏览器"：抢不到端口就排队等待（默认最多 10 分钟）。
// 释放方式：进程退出（含 Ctrl-C / 异常）自动关闭监听端口；也可以显式 releaseBrowserLock()。
import net from 'node:net';

const LOCK_PORT = 47811;
let server = null;

function tryListen() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(null));
    s.listen(LOCK_PORT, '127.0.0.1', () => {
      s.removeAllListeners('error');
      // unref：监听端口不参与事件循环保活，脚本跑完能正常退出（端口随进程退出自动释放）。
      // 少了这一行，verify 跑完会挂在那里不退，锁永远不放，其它仓的验收排到超时。
      s.unref();
      resolve(s);
    });
  });
}

export async function acquireBrowserLock({ waitMs = 600000, pollMs = 2000, label = '', quiet = false } = {}) {
  if (server) return;
  const deadline = Date.now() + waitMs;
  let announced = false;
  for (;;) {
    const s = await tryListen();
    if (s) {
      server = s;
      if (announced && !quiet) console.log(`[browser-lock]${label ? ' ' + label : ''} 拿到浏览器锁，继续`);
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(`[browser-lock] 等待浏览器锁超时（${Math.round(waitMs / 1000)}s）：另一轮验收仍在占用浏览器`);
    }
    if (!announced) {
      if (!quiet) console.log(`[browser-lock]${label ? ' ' + label : ''} 另一轮验收正在用浏览器，排队等待…`);
      announced = true;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

export function releaseBrowserLock() {
  if (!server) return;
  try { server.close(); } catch { /* 已关闭 */ }
  server = null;
}

// 进程结束即释放，避免异常路径把锁留下。
process.on('exit', releaseBrowserLock);
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { releaseBrowserLock(); process.exit(130); });
}
