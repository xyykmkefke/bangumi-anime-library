// 通过 gh api（可用通道）把本地 HEAD 的改动推送到 GitHub，不依赖 git 的 HTTPS 传输
// 用法：
//   node scripts/gh-push.mjs                                   发布：推送 HEAD~1..HEAD 并创建版本标签
//   node scripts/gh-push.mjs --no-tag                          只同步 HEAD~1..HEAD，不建标签
//   node scripts/gh-push.mjs --from origin/main --no-tag \
//     --message "docs: ..."                                    把一段本地提交一次性同步到 main
//   node scripts/gh-push.mjs ... --dry-run                     只打印计划，不调用写接口
// 约定：先本地 commit，再运行；发布模式要求工作区干净，且同版本标签不存在。
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { assertFlags } from './args.mjs';


// 参数校验先于一切：拼错的开关不能被当成「没传」（见 scripts/args.mjs）
assertFlags({ flags: ['--no-tag', '--dry-run'], prefixes: ['--from=', '--message='], consumeNext: ['--from', '--message', '-m'] });
const REPO = 'xyykmkefke/bangumi-anime-library';
// 相对定位仓库根目录，不再硬编码绝对路径（迁移前后均可运行）
const ROOT = path.resolve(import.meta.dirname, '..');
const TAG = 'v' + JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
// 临时请求体目录放在项目内（.loop/tmp），退出时删除：系统临时目录里不再留目录
const tmpRoot = path.join(ROOT, '.loop', 'tmp');
mkdirSync(tmpRoot, { recursive: true });
const tmp = mkdtempSync(path.join(tmpRoot, 'gh-push-'));
process.on('exit', function () { try { rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* 尽力而为 */ } });

function fail(message) {
  console.error('\n[gh-push] ' + message);
  process.exit(2);
}

// 两种写法都要认：`--from main` 与 `--from=main`。
// 只按空格写法查进程参数时，`--from=main` 查不到 → 回落到默认值 HEAD~1，
// 于是「把一段本地提交一次性同步到 main」静默缩成「只推最后一个提交」：
// assertFlags 明确把 `--from=` 列进 prefixes（等号写法是合法用法），
// 一路不报错，推上去的却少了若干个提交，事后只能靠比对远端 tree 才发现。
// 同理 `--message=...` 会丢掉提交信息（回落到 git log 的标题）。
function argValue(name) {
  const eqPrefix = name + '=';
  const eqArg = process.argv.find((a) => a.startsWith(eqPrefix));
  if (eqArg) {
    const inline = eqArg.slice(eqPrefix.length);
    if (!inline) fail(`${name} 需要一个值`);
    return inline;
  }
  const i = process.argv.indexOf(name);
  if (i < 0) return null;
  const value = process.argv[i + 1];
  if (!value || value.startsWith('--')) fail(`${name} 需要一个值`);
  return value;
}

const FROM = argValue('--from') || 'HEAD~1';
const MESSAGE = argValue('--message') || argValue('-m');
const NO_TAG = process.argv.includes('--no-tag');
const DRY = process.argv.includes('--dry-run');

// 工作区必须干净：脚本只读 HEAD，未提交改动不会被推送
const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' }).trim();
if (dirty) fail('工作区有未提交改动，先 commit 再推送：\n' + dirty);

function gh(args, input) {
  const full = ['api', ...args];
  if (input) {
    const file = path.join(tmp, 'body-' + Math.random().toString(36).slice(2) + '.json');
    writeFileSync(file, JSON.stringify(input));
    full.push('--input', file);
  }
  return execFileSync('gh', full, { encoding: 'utf8', timeout: 60000 }).trim();
}

function ghJson(args, input) {
  return JSON.parse(gh(args, input));
}

// 校验同步起点：必须存在，且是 HEAD 的祖先
try {
  execFileSync('git', ['rev-parse', '--verify', `${FROM}^{commit}`], { cwd: ROOT, stdio: 'ignore' });
} catch {
  fail(`--from 引用不存在：${FROM}`);
}
try {
  execFileSync('git', ['merge-base', '--is-ancestor', FROM, 'HEAD'], { cwd: ROOT, stdio: 'ignore' });
} catch {
  // 经 gh API 推送后本地/远端历史会分叉，--from origin/main 通常不是 HEAD 祖先；
  // 这里按 tree 差异同步，最终仍会用远端 tree 与本地 HEAD tree 严格比对。
  console.log(`[gh-push] 提示：--from ${FROM} 不是 HEAD 的祖先，将按 tree 差异同步。`);
}

// 用 name-status 区分新增/修改/删除：删除的文件不能 readFileSync，
// 在 Git tree API 中以 sha: null 表示从远端移除。
// --no-renames：默认开启了重命名检测，R100\told\tnew 会被下面拼成「old<TAB>new」
// 这种不存在的路径，随后 cat-file 直接抛错；拆成 D(old)+A(new) 才能正常推送。
// core.quotepath=false：避免中文文件名被转义成 "\347\225\..." 导致 readFileSync 失败
const rawFiles = execFileSync('git', ['-c', 'core.quotepath=false', 'diff', '--name-status', '--no-renames', FROM, 'HEAD'], {
  cwd: ROOT, encoding: 'utf8',
}).trim().split(/\r?\n/).filter(Boolean);
const files = rawFiles.map((line) => {
  const [status, ...rest] = line.split('\t');
  return { status, path: rest.join('\t') };
});

if (!files.length) {
  fail(`${FROM}..HEAD 没有文件变更，请先 commit。`);
}

// 只允许从 main 发布：脚本把 --from..HEAD 的结果直接写到远端 main。在功能分支上
// 运行会把分支内容静默推到 main——下面「构造 tree == 本地 HEAD tree」的校验比的是
// 同一个 HEAD，识别不出「推错分支」。dry-run 也要拦，避免照着计划真跑。
const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
if (branch !== 'main') {
  fail(`当前分支是 ${branch}，gh-push 只从 main 发布；请先切回 main 再重试。`);
}

const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
const rangeCount = Number(execFileSync('git', ['rev-list', '--count', `${FROM}..HEAD`], {
  cwd: ROOT, encoding: 'utf8',
}).trim());

let subject;
let body;
if (MESSAGE) {
  subject = MESSAGE;
  body = '';
} else if (FROM === 'HEAD~1' && rangeCount === 1) {
  subject = execFileSync('git', ['log', '-1', '--pretty=%s'], { cwd: ROOT, encoding: 'utf8' }).trim();
  body = execFileSync('git', ['log', '-1', '--pretty=%b'], { cwd: ROOT, encoding: 'utf8' }).trim();
} else {
  subject = `sync: ${FROM}..HEAD（${rangeCount} 个提交）`;
  body = execFileSync('git', ['log', '--reverse', '--pretty=- %h %s', `${FROM}..HEAD`], {
    cwd: ROOT, encoding: 'utf8',
  }).trim();
}
const authorName = execFileSync('git', ['config', 'user.name'], { cwd: ROOT, encoding: 'utf8' }).trim();
const authorEmail = execFileSync('git', ['config', 'user.email'], { cwd: ROOT, encoding: 'utf8' }).trim();

console.log('仓库根目录:', ROOT);
console.log('同步范围:', `${FROM}..HEAD（${rangeCount} 个提交）`);
console.log('提交信息:', subject);
if (body) console.log('提交正文:\n' + body);
console.log('待同步文件:', files.map((f) => `${f.status} ${f.path}`).join(', '));
console.log('版本标签:', NO_TAG ? '跳过（--no-tag）' : TAG);

if (DRY) {
  console.log('\n[dry-run] 未调用任何写接口。');
  process.exit(0);
}

// 标签已存在说明该版本已发布过：拒绝重跑，避免把 main 再推一遍或把 tag 指错提交
if (!NO_TAG) {
  const localTag = execFileSync('git', ['tag', '--list', TAG], { cwd: ROOT, encoding: 'utf8' }).trim();
  if (localTag) fail(`本地已存在标签 ${TAG}，拒绝重复发布；如需修复请升版本后重试。`);

  try {
    ghJson([`repos/${REPO}/git/ref/tags/${TAG}`]);
    fail(`远端已存在标签 ${TAG}，拒绝重复发布；如需修复请升版本后重试。`);
  } catch (e) {
    const msg = String(e.stderr || e.message || '');
    if (!/404|Not Found/i.test(msg)) fail('无法确认远端标签是否存在：' + msg.trim());
  }
}

const ref = ghJson([`repos/${REPO}/git/ref/heads/main`]);
const baseCommit = ref.object.sha;
const base = ghJson([`repos/${REPO}/git/commits/${baseCommit}`]);
console.log('远端基线:', baseCommit.slice(0, 7), '本地提交:', headSha.slice(0, 7));

const tree = [];
for (const { status, path: rel } of files) {
  if (status === 'D') {
    // Git tree API：sha=null 表示删除该路径
    tree.push({ path: rel, mode: '100644', type: 'blob', sha: null });
    console.log('delete', rel);
    continue;
  }
  // 必须从 git 对象库读，不能 readFileSync 读工作区文件。
  // 本机 core.autocrlf 打开时，工作区是 CRLF、仓库里是 LF，同一个文件两种字节
  // → blob SHA 必然不同 → 下面「构造的 remote tree 与本地 HEAD 不一致」必然误报。
  // 实测踩过：v1.6.34 的文档同步（只有 .md 改动）被这条卡住，而代码提交因为
  // 恰好只改了 LF 文件才侥幸通过。判据：任何要计算 blob SHA 的地方都必须读 HEAD，
  // 读工作区等于把换行符转换也算进内容里。
  // mode 也必须取自 HEAD：tree SHA 包含 mode，写死 100644 时，可执行脚本
  // （100755）或符号链接（120000）会让构造 tree 与本地必然不等、发布被卡住。
  const lsTree = execFileSync('git', ['ls-tree', 'HEAD', '--', rel], { cwd: ROOT, encoding: 'utf8' }).trim();
  if (!lsTree) fail(`无法从 HEAD 读取 ${rel} 的 tree 条目`);
  const [meta] = lsTree.split('\t');
  const [mode, type] = meta.split(' ');
  if (type !== 'blob') {
    // 子模块（commit）不能当普通 blob 推；直接说清楚，别等 tree 不一致再让人猜
    fail(`${rel} 在 HEAD 中是 ${type}（${mode}），gh-push 只支持普通文件与符号链接。`);
  }
  const blob = ghJson([`--method`, 'POST', `repos/${REPO}/git/blobs`], {
    content: execFileSync('git', ['cat-file', 'blob', `HEAD:${rel}`], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 }).toString('base64'),
    encoding: 'base64',
  });
  tree.push({ path: rel, mode, type: 'blob', sha: blob.sha });
  console.log('blob', rel, blob.sha.slice(0, 7), mode);
}

const newTree = ghJson([`--method`, 'POST', `repos/${REPO}/git/trees`], {
  base_tree: base.tree.sha,
  tree,
});

// 先比对新 tree 与本地 HEAD tree，不一致说明远端基线已分叉，直接中止且不移动 main
const localTree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: ROOT, encoding: 'utf8' }).trim();
if (newTree.sha !== localTree) {
  fail(`构造的 remote tree 与本地 HEAD 不一致，已中止：${newTree.sha} != ${localTree}`);
}

const commit = ghJson([`--method`, 'POST', `repos/${REPO}/git/commits`], {
  message: subject + (body ? '\n\n' + body : ''),
  tree: newTree.sha,
  parents: [baseCommit],
  author: { name: authorName, email: authorEmail, date: new Date().toISOString() },
  committer: { name: authorName, email: authorEmail, date: new Date().toISOString() },
});
try {
  gh([`--method`, 'PATCH', `repos/${REPO}/git/refs/heads/main`], {
    sha: commit.sha,
    force: false,
  });
} catch (e) {
  // 从读基线到 PATCH 之间远端被别人推进：GitHub 返回 422「Update is not a fast
  // forward」。原始异常只有 gh 的 stderr，读的人不知道「没推上去」还是「推坏了」。
  const msg = String(e.stderr || e.message || '');
  if (/422|not a fast forward|Update is not a fast forward/i.test(msg)) {
    fail('远端 main 已被他人推进（非快进），本次未推送；请重新运行本脚本以基于最新远端重建。');
  }
  throw e;
}
console.log('已更新 main →', commit.sha);

const after = ghJson([`repos/${REPO}/git/ref/heads/main`]);
if (after.object.sha !== commit.sha) fail(`远端 main 更新后校验失败：${after.object.sha} != ${commit.sha}`);
// 复核远端提交的 tree 是否真等于本地 HEAD：上面只比 ref 指针与刚写入的 commit.sha，
// 打印「tree 校验一致」其实是 commit 之前的结论。这里按 API 重新读一次。
const pushed = ghJson([`repos/${REPO}/git/commits/${commit.sha}`]);
if (!pushed.tree || pushed.tree.sha !== localTree) {
  fail(`推送后复核失败：远端提交 tree ${pushed.tree && pushed.tree.sha} != 本地 HEAD tree ${localTree}`);
}
console.log('推送后复核一致:', localTree);

// 记录本次实际推送的远端状态：origin/main 跟踪引用可能因网络滞后，doctor 以此为准
try {
  writeFileSync(path.join(ROOT, '.git', 'yuc-remote-state.json'), JSON.stringify({
    repo: REPO,
    main: commit.sha,
    tree: localTree,
    updatedAt: new Date().toISOString(),
  }, null, 2));
  console.log('已记录远端状态 → .git/yuc-remote-state.json');
} catch (e) {
  console.log('远端状态记录失败（不影响发布）：' + String(e.message).slice(0, 80));
}

// 同步本地跟踪引用：先尝试 fetch 取得 API 创建的提交对象；失败则只提示，不影响已完成的推送
let fetched = false;
try {
  execFileSync('git', ['fetch', 'origin', 'main'], { cwd: ROOT, stdio: 'ignore', timeout: 15000 });
  fetched = true;
} catch {}
try {
  execFileSync('git', ['update-ref', 'refs/remotes/origin/main', commit.sha], { cwd: ROOT, stdio: 'ignore' });
  console.log('已更新本地 origin/main →', commit.sha.slice(0, 7));
} catch {
  console.log(`远端 main 已更新；本地 origin/main 未同步（对象尚未取回${fetched ? '' : '，git fetch 失败'}）。`);
}

if (NO_TAG) {
  console.log('已跳过标签创建（--no-tag）');
} else {
  const tag = ghJson([`--method`, 'POST', `repos/${REPO}/git/tags`], {
    tag: TAG,
    message: TAG,
    object: commit.sha,
    type: 'commit',
    tagger: { name: authorName, email: authorEmail, date: new Date().toISOString() },
  });
  try {
    gh([`--method`, 'POST', `repos/${REPO}/git/refs`], {
      ref: `refs/tags/${TAG}`,
      sha: tag.sha,
    });
    console.log('已创建标签', TAG);
  } catch (e) {
    // 重跑或并发时 ref 可能已存在：只有确认它指向本次提交才算成功，否则必须非零退出
    let existing = null;
    try {
      const ref = ghJson([`repos/${REPO}/git/ref/tags/${TAG}`]);
      existing = ref.object.type === 'tag'
        ? ghJson([`repos/${REPO}/git/tags/${ref.object.sha}`]).object.sha
        : ref.object.sha;
    } catch {}
    if (existing !== commit.sha) {
      fail(
        `标签 ${TAG} 创建失败：${String(e.message).split('\n')[0]}\n` +
        `main 已推进到 ${commit.sha.slice(0, 7)}，但标签缺失或指向其他提交。\n` +
        `请单独补建该标签（gh api repos/${REPO}/git/refs），不要重跑本脚本。`,
      );
    }
    console.log(`标签 ${TAG} 已存在且指向 ${commit.sha.slice(0, 7)}，视为成功`);
  }
  // 远端标签建好了，本地也要有：smoke 会比对「本地 tag 与远端 tag 指向同一提交」，
  // 少了本地那条，发布后的第一轮 smoke 必然 14/15（实测 v1.6.67 就是这样），
  // 而报错给的下一步是 `git fetch --tags`——本机 HTTPS 不通，这句提示根本执行不了。
  // 远端提交对象通常就在本地（上面刚更新过 origin/main），直接打本地注释标签即可；
  // 对象确实没取回时只说一句，不阻断发布。
  // 对象在本地就建标签；不在就只提示，不阻断发布。两个动作分开 try：
// 合成一个 try 时，tag.gpgSign=true / 同名冲突 / 权限失败都会被误报成
  // 「提交对象不在本地，去 git fetch --tags」。
  let hasCommitObject = false;
  try {
    execFileSync('git', ['cat-file', '-t', commit.sha], { cwd: ROOT, stdio: 'ignore' });
    hasCommitObject = true;
  } catch {}
  if (!hasCommitObject) {
    console.log('本地标签未创建（提交对象不在本地）：请在有网络的机器上 git fetch --tags，或等下次推送时补上');
  } else if (!execFileSync('git', ['tag', '--list', TAG], { cwd: ROOT, encoding: 'utf8' }).trim()) {
    try {
      execFileSync('git', ['tag', '-a', TAG, commit.sha, '-m', TAG], { cwd: ROOT, stdio: 'ignore' });
      console.log('已创建本地标签', TAG);
    } catch (e) {
      console.log(`本地标签创建失败：${String(e.stderr || e.message || '').split('\n')[0]}`);
    }
  }
}
