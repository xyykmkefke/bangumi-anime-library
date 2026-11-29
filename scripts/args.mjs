// 工具自身的参数校验：拼错的开关不能被静默忽略。
//
// 为什么需要：所有脚本都用 `process.argv.includes('--strict')` 这种写法读开关，
// 于是 `--stric`（少个 t）等价于「没传」——`npm run doctor -- --stric` 会照常跑
// **非严格** 版本并退出 0；`npm run fetch-data -- --dryrun` 会**真的写数据文件**；
// `gh-push --dryrun` 会真的推送。这些都不会报错，只会「按你猜的前缀执行」。
//
// 用法：在脚本读参数之前调用
//   assertFlags({ flags: ['--strict'] })
//   assertFlags({ flags: ['--dry-run'], prefixes: ['--from='], consumeNext: ['--from'] })
// 未识别的开关或多余的位置参数会打印说明并以退出码 2 结束。

export function assertFlags({ flags = [], prefixes = [], consumeNext = [], allowStray = false } = {}) {
  const argv = process.argv.slice(2);
  const unknown = [];
  const stray = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (consumeNext.includes(a)) {
      i += 1; // 这个开关的取值是下一个参数，不是多余参数
      continue;
    }
    if (a.charAt(0) !== '-') {
      stray.push(a);
      continue;
    }
    if (flags.includes(a)) continue;
    if (prefixes.some((p) => a.startsWith(p))) continue;
    unknown.push(a);
  }
  if (unknown.length || (stray.length && !allowStray)) {
    const name = process.argv[1] ? process.argv[1].split(/[\\/]/).pop() : 'script';
    if (unknown.length) console.error(`[${name}] 无法识别的开关：${unknown.join(' ')}`);
    if (stray.length && !allowStray) console.error(`[${name}] 多余的参数：${stray.join(' ')}`);
    const known = [...flags, ...prefixes.map((p) => p + '…'), ...consumeNext.map((c) => c + ' <值>')];
    console.error(`[${name}] 可用：${known.length ? known.join(' ') : '（无，直接运行即可）'}`);
    console.error(`[${name}] 提示：拼错的开关不会被忽略——工具宁可报错，也不按猜测执行。`);
    process.exit(2);
  }
}