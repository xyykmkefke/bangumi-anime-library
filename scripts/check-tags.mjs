// tag 完整性审计：本地 tag 与远端 tag 是否存在、指向同一提交、对象类型是否一致
// 用法：node scripts/check-tags.mjs [--strict]
// 默认只报告；--strict 有不一致时以 1 退出。需要网络与 origin。
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { assertFlags, envBool } from './args.mjs';


// 参数校验先于一切：拼错的开关不能被当成「没传」（见 scripts/args.mjs）
assertFlags({ flags: ['--strict'] });
const ROOT = path.resolve(import.meta.dirname, '..');
const STRICT = process.argv.includes('--strict');
const REPO = 'xyykmkefke/bangumi-anime-library';

function git(args) {
  // 网络操作（ls-remote）加超时，避免 GitHub 不可达时长时间挂起
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', timeout: 15000 }).trim();
}

function ghJson(args) {
  return JSON.parse(execFileSync('gh', ['api', ...args], { encoding: 'utf8', timeout: 30000 }));
}

const local = new Map();
for (const line of git(['for-each-ref', 'refs/tags', '--format=%(refname:short)|%(objecttype)|%(objectname)|%(*objectname)']).split(/\r?\n/).filter(Boolean)) {
  const [name, type, obj, peeled] = line.split('|');
  local.set(name, { type, obj, peeled: peeled || obj });
}

let remoteRaw = null;
if (envBool('TAGS_FORCE_GH')) {
  console.log('TAGS_FORCE_GH=1，跳过 git ls-remote，直接走 gh api');
} else {
  try {
    remoteRaw = git(['ls-remote', '--tags', 'origin']);
  } catch (e) {
    console.error('git ls-remote 失败，尝试 gh api 回退：' + String(e.message).split('\n')[0]);
  }
}

let remote;
if (remoteRaw !== null) {
  remote = new Map();
  for (const line of remoteRaw.split(/\r?\n/).filter(Boolean)) {
    const [sha, ref] = line.split('\t');
    const m = ref.match(/^refs\/tags\/(.+?)(\^\{\})?$/);
    if (!m) continue;
    const rec = remote.get(m[1]) || { direct: null, peeled: null };
    if (m[2]) rec.peeled = sha;
    else rec.direct = sha;
    remote.set(m[1], rec);
  }
} else {
  try {
    // 分页取全：默认 per_page=30、上限 100，tag 超过一页时只取首页会误报 missing-remote
    const refs = [];
    for (let page = 1; page <= 20; page += 1) {
      const batch = ghJson([`repos/${REPO}/git/refs/tags?per_page=100&page=${page}`]);
      refs.push(...batch);
      if (batch.length < 100) break;
    }
    // 「注释标签指向哪个提交」用一次 /tags 列表批量取，不再逐个 /git/tags/{sha} 解析：
    // 79 个标签逐个解析要 80 次请求、三分钟，且任何一次请求抖动整轮审计就以 2 退出。
    // /tags 对注释标签返回的正是它的 peeled 提交，对轻量标签返回提交本身（两者都实测过）。
    const commits = new Map();
    for (let page = 1; page <= 20; page += 1) {
      const batch = ghJson([`repos/${REPO}/tags?per_page=100&page=${page}`]);
      for (const t of batch) commits.set(t.name, (t.commit && t.commit.sha) || null);
      if (batch.length < 100) break;
    }
    remote = new Map();
    for (const ref of refs) {
      const name = ref.ref.replace(/^refs\/tags\//, '');
      // 只有 annotated tag 才有「peeled 提交」；轻量标签直接指向提交，peeled 必须留空。
      // 这里原来无条件 `let peeled = ref.object.sha`，于是轻量标签被推断成 annotated，
      // 与本地 `commit` 类型对不上，报出「本地 commit ≠ 远端 tag」的假不一致
      // （v1.6.29 是远端唯一的轻量标签，一直被误报，`--strict` 会因此以 1 退出）。
      let peeled = null;
      if (ref.object.type === 'tag') {
        // 列表接口与 refs 短暂不同步（或标签刚建完）时退回逐个解析，宁可慢也不要漏判
        peeled = commits.get(name) || ghJson([`repos/${REPO}/git/tags/${ref.object.sha}`]).object.sha;
      }
      remote.set(name, { direct: ref.object.sha, peeled });
    }
    console.log('远端 tag 经 gh api 读取（git HTTPS 不可用）');
  } catch (e) {
    console.error('无法读取远端 tag（git 与 gh api 均失败）：' + String(e.message).split('\n')[0]);
    process.exit(2);
  }
}

const issues = [];
const notes = [];

// 当前版本号必须真的发布过：版本五处升了、代码也推了，却漏建标签时，
// 应用会按 `@v<version>` 去 CDN 拉全库（index.html 的 fullDataSources），标签不存在就是 404，
// 线上只能白跑两个 CDN 再回退本站。下面那个逐条比对只覆盖「两边都存在的标签」，
// 缺的那条两边都没有，恰恰查不出来——v1.6.71 就这样带着 warn 上线了。
const versionTag = 'v' + JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
if (!local.has(versionTag) && !remote.has(versionTag)) {
  issues.push({
    name: versionTag,
    kind: 'missing-version',
    detail: '当前版本号没有标签（发布未完成：CDN 会 404）',
  });
} else if (remote.has(versionTag)) {
  // 标签在、Release 不在同样算发布链断了：Release 是发布记录的唯一入口
  try {
    ghJson([`repos/${REPO}/releases/tags/${versionTag}`]);
  } catch (e) {
    const msg = String(e.stderr || e.message || '');
    issues.push({
      name: versionTag,
      kind: /404|Not Found/i.test(msg) ? 'missing-release' : 'release-unreadable',
      detail: /404|Not Found/i.test(msg) ? '远端缺 Release' : '无法确认 Release 是否存在',
    });
  }
}

const names = [...new Set([...local.keys(), ...remote.keys()])]
  .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
for (const name of names) {
  const l = local.get(name);
  const r = remote.get(name);
  if (!l) { issues.push({ name, kind: 'missing-local', detail: '本地缺失' }); continue; }
  if (!r) { issues.push({ name, kind: 'missing-remote', detail: '远端缺失' }); continue; }
  const remotePeeled = r.peeled || r.direct;
  const remoteType = r.peeled ? 'tag' : 'commit';
  if (l.peeled !== remotePeeled) {
    issues.push({ name, kind: 'target', detail: `本地 ${l.peeled.slice(0, 7)} ≠ 远端 ${remotePeeled.slice(0, 7)}` });
  }
  if (l.type !== remoteType) {
    // 本地轻量 / 远端注释、但指向同一个提交：这不是错误，是「本机取不回注释标签对象」时的
    // 合法形态——`git tag -a` 要求那个 tag 对象在本地，而 gh-push 重建的提交对象常常只能
    // 单独取回（v1.6.68 就是这样：`git update-ref` 也拒绝写不存在的对象）。
    // 它不改变任何语义（tag → 同一提交），因此只记一条说明；指向别的提交由 target 检查兜住。
    if (l.type === 'commit' && l.peeled === remotePeeled) {
      notes.push({ name, detail: `本地轻量 / 远端注释，指向同一提交 ${l.peeled.slice(0, 7)}` });
    } else {
      issues.push({ name, kind: 'type', detail: `本地 ${l.type} ≠ 远端 ${remoteType}` });
    }
  }
}

console.log(`tag 审计：本地 ${local.size}，远端 ${remote.size}，共 ${names.length}`);
for (const n of notes) console.log(`  · ${n.name} [type] ${n.detail}（按一致处理）`);
for (const it of issues) console.log(`  ✗ ${it.name} [${it.kind}] ${it.detail}`);
if (!issues.length) console.log('  ✓ 全部一致');
else console.log(`\n结果：${issues.length} 处不一致${STRICT ? '' : '（默认只报告；--strict 以 1 退出）'}`);

// 记录最近一次本地审计，doctor 用来提醒过期（CI 里不依赖本地 tag，不做此检查）
try {
  writeFileSync(path.join(ROOT, '.git', 'yuc-tag-audit.json'), JSON.stringify({
    checkedAt: new Date().toISOString(),
    local: local.size,
    remote: remote.size,
    issues: issues.length,
  }, null, 2));
} catch {}

if (STRICT && issues.length) process.exit(1);
