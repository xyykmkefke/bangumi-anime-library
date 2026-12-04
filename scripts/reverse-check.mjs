// 反向验证：逐条把修复改回缺陷态，确认对应断言会 FAIL。
// 用法：node scripts/reverse-check.mjs
//
// 为什么需要这个脚本：
// 「断言通过」只证明当前代码满足条件，不能证明断言真的在测那件事。
// 唯一可靠的判据是——把被测代码改回修复前，断言必须 FAIL。
// 不 FAIL 的断言是装饰品：它可能在测一个恒真条件，或者被测代码根本没被触及。
//
// 做法：对每个 case，把 index.html 里的「修复后片段」替换成「修复前片段」，
// 跑一次只含目标断言的定向验收，记录该断言是否 FAIL，然后还原文件。
// 全程用备份/还原保证文件内容不变（含换行符）。

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertFlags } from './args.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = path.join(ROOT, 'index.html');
// 打补丁期间把原文落盘一份：只放内存时，强杀/关终端/断电都会让 index.html
// 永久停在缺陷态（Windows 的 SIGTERM 是 TerminateProcess，监听器不会执行）。
const BAK = HTML + '.revcheck.bak';

// 同目录 tmp+rename：写一半被杀不会留下半截 HTML。
async function writeAtomic(file, content) {
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, content, 'utf8');
  await fs.rename(tmp, file);
}

// 每条：断言标题（用于在输出里定位）、修复后片段、修复前片段
const CASES = [
  {
    name: '时间线季度分组按数值降序',
    after: `    return Object.keys(groups).sort(function (a, b) {
      var pa = a.split('-');
      var pb = b.split('-');
      return (Number(pb[0]) - Number(pa[0])) || (Number(pb[1] || 0) - Number(pa[1] || 0));
    }).map(function (key) {`,
    before: `    return Object.keys(groups).sort().map(function (key) {`,
  },
  {
    name: '无日期条目归入「日期待定」列',
    after: `      var d = x.d ? new Date(x.d + 'T00:00:00') : null;
      if (d && !isNaN(d.getTime())) cols[d.getDay()].push(x);
      else unknown.push(x);`,
    before: `      var d = x.d ? new Date(x.d + 'T00:00:00') : null;
      cols[d && !isNaN(d.getTime()) ? d.getDay() : 1].push(x);`,
  },
  {
    name: '详情打开时背景被 inert 且滚动被锁',
    after: `      if (on) {
        if ('inert' in el) el.inert = true;
        el.setAttribute('aria-hidden', 'true');
      } else {`,
    before: `      if (on) {
        /* 缺陷态：不设 inert，也不设 aria-hidden */
      } else {`,
  },
  {
    name: '焦点在弹窗外时 Tab 被拉回弹窗内',
    after: `    if (!container.contains(active)) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
      return;
    }`,
    before: `    if (!container.contains(active)) {
      /* 缺陷态：焦点在弹窗外时直接放行 Tab */
      return;
    }`,
  },
  {
    name: 'Esc 收起搜索后 aria-expanded 同步为 false',
    after: `        var wasOpen = bar.classList.contains('search-open');
        bar.classList.remove('search-open');
        if (wasOpen) {
          var toggle = $('searchToggle');
          if (toggle) {
            toggle.setAttribute('aria-expanded', 'false');
            if (searchEl === document.activeElement) toggle.focus();
          }
        }`,
    before: `        bar.classList.remove('search-open');`,
  },
  {
    name: '状态按钮的选中态暴露 aria-pressed',
    after: `      var on = myMap[id].s === s;
      return '<button data-status="' + s + '" aria-pressed="' + on + '"' +
        (on ? ' class="active"' : '') + '>' + STATUS[s] + '</button>';`,
    before: `      var on = myMap[id].s === s;
      return '<button data-status="' + s + '"' +
        (on ? ' class="active"' : '') + '>' + STATUS[s] + '</button>';`,
  },
  {
    name: '详情关闭后背景锁定被解除',
    // 注意不能直接删掉整句 lockBackground(false)：
    // 那样背景永远 inert，后续断言全都没法点击，整套验收在到达本断言前就崩了，
    // 结果会是「没测到」而不是「测出缺陷」。改成只留下最窄的一处缺陷——
    // 关闭时不解除滚动锁（inert 照常恢复，页面还能用，只是滚不动）。
    after: `      document.body.classList.remove('modal-open');
      // overflow:hidden 解除后浏览器可能把滚动位置重置成 0，主动恢复
      if (modalScrollY) window.scrollTo(0, modalScrollY);
      modalScrollY = 0;`,
    before: `      // 缺陷态：关闭时不解除滚动锁（inert 照常恢复，页面还能用只是滚不动）
      if (modalScrollY) window.scrollTo(0, modalScrollY);
      modalScrollY = 0;`,
  },
  {
    name: '结果数区域对读屏可见（aria-live）',
    after: `<span id="resultLive" role="status" aria-live="polite" aria-atomic="true"><b id="resultCount">0</b><span id="resultLabel"></span></span>`,
    before: `<span id="resultLive"><b id="resultCount">0</b><span id="resultLabel"></span></span>`,
  },
  // ---- 第三轮（2026-11-28）：撤销链路完整性 ----
  {
    // 缺陷态：后台提示在撤销窗口期内直接覆盖 toast 容器 → 撤销按钮被 innerHTML='' 清掉
    name: '撤销窗口期内后台提示排队，且不销毁撤销计时器',
    after: `    if (!action && opts && opts.quiet && toastAction && Date.now() < toastAction.until) {
      toastQueue = msg;
      return;
    }`,
    before: `    /* 缺陷态：不排队，后台提示直接覆盖掉撤销按钮 */`,
  },
  {
    // 缺陷态：无条件推迟一切提示 → 用户点分享/导出后 5 秒内毫无反馈
    name: '撤销窗口期只推迟后台提示，不推迟用户操作反馈',
    after: `    if (!action && opts && opts.quiet && toastAction && Date.now() < toastAction.until) {`,
    before: `    if (!action && toastAction && Date.now() < toastAction.until) {`,
  },
  {
    // 缺陷态：清空撤销用整体替换 → 抹掉窗口期内的并发新增
    name: '清空后撤销不抹掉期间的并发新增',
    after: `        Object.keys(snapshot).forEach(function (id) {
          // 已被重新加入的点保留现在那条（可能是用户在别处改了状态），不覆盖
          if (!myMap[id]) myMap[id] = snapshot[id];
        });`,
    before: `        myMap = snapshot;`,
  },
  {
    // 缺陷态：先清掉计时器再排队 → 撤销条永不自动收起（且排队提示永不补显示）
    // 注意保留排队逻辑本身，只把 clearTimeout 提前：这样「按钮还在」仍成立，
    // 但「按时收起 / 补显示」必然失败，精准命中目标断言。
    name: '撤销条到期自动收起',
    after: `    if (!action && opts && opts.quiet && toastAction && Date.now() < toastAction.until) {
      toastQueue = msg;
      return;
    }
    clearTimeout(toastTimer);`,
    before: `    clearTimeout(toastTimer);
    if (!action && opts && opts.quiet && toastAction && Date.now() < toastAction.until) {
      toastQueue = msg;
      return;
    }`,
  },
  {
    // 缺陷态：卡片长按菜单「移出」不给撤销（第三轮修复前原样）
    name: '卡片长按菜单「移出」有撤销',
    after: `      toast('已移出我的番剧：' + (ritem ? (ritem.cn || ritem.n || '') : ''), {
        label: '撤销',
        fn: function () {
          myMap[id] = rprev;
          clearDeleted(id);
          if (!saveMine()) return;
          render();
          toast('已恢复：' + (ritem ? (ritem.cn || ritem.n || '') : ''));
        }
      });`,
    before: `      toast('已移出我的番剧：' + (ritem ? (ritem.cn || ritem.n || '') : ''));`,
  },
  {
    // 缺陷态：详情页「移出」不给撤销（第三轮修复前原样）
    name: '详情页「移出」有撤销',
    after: `      toast('已移除：' + name, {
        label: '撤销',
        fn: function () {
          myMap[id] = dprev;
          clearDeleted(id);
          if (!saveMine()) return;
          render();
          // 详情可能已经关掉或切到别的番剧了，只在还停在这一部时才重绘
          if (modalId === id) renderDetail(id);
          toast('已恢复：' + name);
        }
      });`,
    before: `      toast('已移除：' + name);`,
  },
  // ---- 第四轮（2026-11-28）：撤销覆盖度补全 ----
  {
    // 缺陷态：删除视图既无撤销也无提示（第四轮修复前原样，splice 完直接重绘）
    name: '删除已保存视图有撤销',
    after: `      renderViewsMenu();
      // 保存的视图是用户手搭出来的筛选组合，删掉就得重搭一遍——此前既没有撤销，
      // 连提示都没有，点错一下悄无声息地没了
      toast('已删除视图：' + gone.name, {
        label: '撤销',
        fn: function () {
          var cur = loadViews();
          // 按原下标插回；若期间又删了别的视图导致下标失效，就放回末尾
          if (idx >= 0 && idx <= cur.length) cur.splice(idx, 0, gone);
          else cur.push(gone);
          if (!saveViews(cur)) {
            toast(viewsCorrupt
              ? '撤销失败：视图数据读取失败，已停止写入。请先导出备份'
              : '撤销失败：本地存储不可用');
            return;
          }
          renderViewsMenu();
          toast('已恢复视图：' + gone.name);
        }
      });
      return;`,
    before: `      renderViewsMenu();
      return;`,
  },
  {
    // 缺陷态：导入不提供撤销（第四轮修复前原样：只报一句结果就完事）。
    // 整段替换而不是留残骸：只把 toast 换成单参调用会把后面的 fn 变成游离语法，
    // 页面直接抛异常、整套验收在到达目标断言前就崩了，结果是「没测到」而不是「测出缺陷」。
    name: '导入备份有撤销',
    after: `        toast(summary, {
          label: '撤销',
          fn: function () {
            var rolled = 0;
            var skippedDirty = 0;
            Object.keys(preImport).forEach(function (id) {
              var pre = preImport[id];
              var now = myMap[id];
              // 导入之后用户又亲手改过这一条（u 变新了）就不动它——
              // 撤销导入不该顺手把用户导入后的操作一起抹掉
              if (now && pre && pre !== 'tomb-only' && Number(now.u) > Number(pre.u)) { skippedDirty += 1; return; }
              // 只写了墓碑、清单里本来就没有这条：撤销就是把墓碑摘掉。
              // 不能走下面的 \`pre === null\` 分支——那条是「导入新增了条目，撤销要删掉它」，
              // 方向正好相反（这里 myMap 里本来就没有东西可删）。
              if (pre === 'tomb-only') {
                if (!myMap[id] && myDeleted[id]) { clearDeleted(id); rolled += 1; }
                return;
              }
              if (pre === null) {
                // 原本不存在：删掉。同时补墓碑，否则云同步会把这条从远端又拉回来
                if (myMap[id]) { delete myMap[id]; markDeleted(id); rolled += 1; }
                return;
              }
              // 原本存在：恢复成导入前的状态
              myMap[id] = { s: pre.s, t: pre.t, ep: pre.ep, u: pre.u };
              clearDeleted(id);
              rolled += 1;
            });
            if (!rolled) {
              toast('导入后这些条目已被改动，未回滚');
              return;
            }
            persistDeleted();
            if (!saveMine()) return;
            render();
            toast('已撤销导入：回滚 ' + rolled + ' 部' +
              (skippedDirty ? '，跳过 ' + skippedDirty + ' 部导入后被改动过的' : ''));
          }
        });`,
    before: `        toast(summary);`,
  },
  {
    // 缺陷态：撤销新增条目时不写墓碑 → 云同步会把它从远端拉回来。
    // 注意这里只把 markDeleted 摘掉，进度回滚照旧 —— 两条断言是独立性质，
    // 这样「进度回滚」仍 PASS 而「补写墓碑」FAIL，正好说明它们测的不是同一件事。
    name: '撤销导入删除新增条目时补写墓碑',
    after: `                if (myMap[id]) { delete myMap[id]; markDeleted(id); rolled += 1; }`,
    before: `                if (myMap[id]) { delete myMap[id]; rolled += 1; }`,
  },
  {
    // 缺陷态：撤销导入时无条件回滚，不检查导入后是否被改过
    name: '撤销导入不覆盖导入后被改动过的条目',
    after: `              if (now && pre && pre !== 'tomb-only' && Number(now.u) > Number(pre.u)) { skippedDirty += 1; return; }`,
    before: `              /* 缺陷态：不检查导入后是否被改动，一律回滚 */`,
  },
  {
    // 缺陷态：一条都没改动时也给撤销按钮（点了什么都不会发生）
    name: '导入无实际改动时不提供撤销按钮',
    after: `        if (!Object.keys(touched).length) {
          toast(summary);
          return;
        }`,
    before: `        /* 缺陷态：不判断是否有实际改动，总是给撤销按钮 */`,
  },
  // ---- 第五轮（2026-11-28）：视图容量与写失败可见 ----
  {
    // 缺陷态：超出上限静默挤掉，提示只说「已保存」（第五轮修复前原样）
    name: '视图超出上限时提示点名被挤掉的条目',
    after: `      var msg = '已保存视图：' + name.trim();
      if (evicted.length) {
        var names = evicted.map(function (v) { return v.name; }).filter(Boolean);
        msg = '已保存视图：' + name.trim() + '（超出 ' + VIEWS_MAX + ' 个上限，' +
          (names.length ? '已挤掉：' + names.join('、') : '已挤掉最早 ' + evicted.length + ' 个') + '）';
      }`,
    before: `      var msg = '已保存视图：' + name.trim();`,
  },
  {
    // 缺陷态：保存视图不给撤销（挤掉了就找不回来）
    name: '撤销保存视图能把被挤掉的旧视图拿回来',
    after: `      toast(msg, {
        label: '撤销',
        fn: function () {
          // 直接按「删掉刚存的那个、把被挤掉的放回去」来还原
          var cur = loadViews().filter(function (v) { return v.name !== name.trim(); });
          evicted.forEach(function (v) { cur.push(v); });
          if (!saveViews(cur)) {
            toast(viewsCorrupt
              ? '撤销失败：视图数据读取失败，已停止写入。请先导出备份'
              : '撤销失败：本地存储不可用');
            return;
          }
          renderViewsMenu();
          toast('已撤销保存视图：' + name.trim());
        }
      });`,
    before: `      toast(msg);`,
  },
  {
    // 缺陷态：不管有没有超上限都拼「挤掉」文案（边界性质：未满时不该出现）
    name: '视图未满时提示不出现「挤掉」字样',
    after: `      var evicted = arr.length > VIEWS_MAX ? arr.slice(VIEWS_MAX) : [];`,
    before: `      var evicted = arr.slice(VIEWS_MAX); if (!evicted.length) evicted = [{ name: '（无）' }];`,
  },
  {
    // 缺陷态：viewFail 那条的缺陷形态是「写失败也照报已保存」，
    // 即 saveViews 不返回布尔、调用方无从判断。
    name: '视图写失败时说失败而不是已保存',
    after: `      var okv = saveViews(arr);`,
    before: `      var okv = true; saveViews(arr);`,
  },
  {
    // 缺陷态：清单损坏时照常导出内存里的空清单（items: []），
    // 提示却写着「原件已备份」——用户拿到的是一份「我什么都没收藏」的备份。
    name: '清单损坏时导出的是原件而不是空清单',
    after: `    if (mineCorrupt) {
      var raw = brokenRaw();
      if (!raw) {
        toast('样品已损坏且未留存原件，无法导出。若曾导出过备份，请用「导入备份」恢复');
        return;
      }
      download('我的番剧-原件-' + stamp() + '.txt', raw, 'text/plain');
      toast('已导出损坏原件（' + raw.length + ' 字节）。原件是未修复的原始内容，请保留备查');
      return;
    }`,
    before: `    if (false) { void brokenRaw; }`,
  },
  {
    // 缺陷态：墓碑写失败被空 catch 吞掉，toast 照旧说「已移出」。
    // 单独成条：与「可见性」是两件事——一个实现可能加了口径正确的文案，
    // 却没有真的把失败记下来（反过来也可能）。
    name: '删除标记写失败时提示说明「下次同步可能拉回来」',
    after: `      delFailedAt = Date.now();
      // toast 三秒就没了，而这件事的后果要等到下次同步才显形，
      // 必须留一条不会被覆盖的常驻通道。文案只讲「删除标记」，因为清单本体是写成功的。
      showStorageWarn(DEL_WARN_TEXT, 'del');
      return false;`,
    before: `      return false;`,
  },
  {
    // 缺陷态：写入恢复后不撤横幅，那条警告会一直挂在屏幕上，
    // 用户以为问题还在（而它只是几分钟前的历史状态）。
    name: '删除标记写入恢复后撤掉该横幅',
    after: `      if (delFailedAt) {
        delFailedAt = 0;
        clearStorageWarn('del');
      }`,
    before: `      /* 缺陷态：写成功也把警告留着 */`,
  },
  {
    // 缺陷态：令牌写失败当作成功，继续走同步，刷新后配置消失。
    name: '令牌保存失败时不报「已连接」而明确说失败',
    after: `    if (!saveSyncCfg(cfg)) {
      setSyncStatus('令牌保存失败：本地存储不可用（配额满或隐私模式）', 'err');
      toast('令牌未能保存到本机：刷新后需要重新填写。请检查浏览器存储设置');
      return;
    }
    syncNow(false);`,
    before: `    saveSyncCfg(cfg);
    syncNow(false);`,
  },
  {
    // 缺陷态：「收藏 N 部」用筛选后的 list.length。
    // 点一下「在看」，同屏 tab 徽标还写着 3、下面却变成「收藏 1 部」，
    // 用户会以为自己误删了 2 部。
    name: '「收藏 N 部」的 N 是收藏总数，不随状态筛选变',
    after: `      $('statCount').textContent = mineTotal;`,
    before: `      $('statCount').textContent = list.length;`,
  },
  {
    // 缺陷态：清单里同时装着想看/在看/弃番，却统一叫「已看番剧」。
    // 实测 3 部收藏里只有 1 部看完，紧挨着的状态行写着「想看 1 / 在看 1 / 看完 1」。
    name: '收藏条数不写成「已看番剧」而只陈述条数',
    after: `      labelText = list.length === mineTotal ? '部收藏' : '部 · 当前筛选';`,
    before: `      labelText = '部已看番剧';`,
  },
  {
    // 缺陷态：幽灵记录（myMap 有、库中无）落进「换个状态看看」。
    // 那几句话在承诺一件做不到的事——用户怎么换筛选都看不到，因为数据不在库里。
    // 复现方式：把 `if (!mineTotal)` 变成恒假，mineTotal 为 0 时会一路落到
    // 末尾那句「当前筛选下还没有番剧，换个状态看看」——正是修复前的行为。
    name: '幽灵记录下的空态说明「不在当前数据库」',
    after: `        if (!mineTotal) {
          if (Object.keys(myMap).length) {`,
    before: `        if (false) {
          if (Object.keys(myMap).length) {`,
  },
  {
    // 缺陷态：按钮文案写着「导出备份核对」，却没接动作——点了什么都不发生。
    // 这正是本轮要消掉的「说了但做不到」，不能修完三处又新造一处。
    name: '幽灵记录空态里的「导出备份核对」按钮真的触发导出',
    after: `    if (e.target.closest('#exportGhostBtn')) {
      // 按钮文案承诺的是「导出备份核对」，就必须真的触发导出。
      // 不能改个文案却没接动作——那正是本轮要消掉的「说了但做不到」。
      // 导出入口本身的 mineCorrupt 分支与正常分支都在 exportBtn 上，直接复用。
      var expBtn = $('exportBtn');
      if (expBtn) expBtn.click();
      return;
    }`,
    before: `    if (e.target.closest('#exportGhostBtnX')) { return; }`,
  },
  {
    // 缺陷态：导出走原始的 Object.keys(myMap)，把库里不存在的幽灵 id 也写进备份。
    // 界面「收藏 4 部」、导出「已导出 5 部」、导入「跳过 1 条」——同一次往返三个数字。
    name: '导出条数与界面收藏数一致，且说明有几条未计入',
    after: `    var ids = Object.keys(myMap).filter(function (id) {
      return byId.has(id);
    }).map(function (id) {`,
    before: `    var ids = Object.keys(myMap).map(function (id) {`,
  },
  {
    // 缺陷态：MD 标题用未过滤的 sortedMine().length，表格却跳过幽灵行 —— 同一个文件里两个数字。
    name: 'Markdown 导出的「共 N 部」与表格行数一致',
    after: `    var ids = sortedMine().filter(function (id) { return byId.has(id) && myMap[id]; });`,
    before: `    var ids = sortedMine();`,
  },
  {
    // 缺陷态：导入不设进度上限，ep=9999 原样写进「总话数 1」的条目。
    // 而导入取 max、合并也取 max —— 用户之后在界面上再也降不下来。
    name: '导入的进度超出总话数时按上限收拢并说明',
    after: `          var tot = Number((byId.get(id) || {}).e) || 0;
          if (tot > 0 && ep > tot) { ep = tot; epClamped += 1; }`,
    before: `          /* 缺陷态：不设上限 */`,
  },
  {
    // 缺陷态：导出的 payload 不带 deleted，删除事件完全不跟着备份走。
    name: '导出的备份带上删除记录（墓碑）',
    after: `      items: ids,
      deleted: tombOut
    };`,
    before: `      items: ids
    };`,
  },
  {
    // 缺陷态：导入端忽略备份里的墓碑。
    name: '换设备导入后删除记录落盘，删掉的条目不会复活',
    after: `        Object.keys(bakDeleted).forEach(function (id) {
          if (!/^\\d+$/.test(id)) return;`,
    before: `        [].forEach(function (id) {
          if (!/^\\d+$/.test(id)) return;`,
  },
  // ---- 第九轮（2026-11-28）：数据可达性 / 边界反馈 ----
  {
    // 缺陷态：按「有没有首播日期」过滤数据，无日期的条目全被丢掉。
    // 这是 v1.1.0 就存在的原始写法，直到本轮才认清它不是「数据清洗」而是「数据丢失」。
    name: '没有首播日期的条目仍能被搜到并渲染',
    after: `    DATA = (window.ANIME_DATA || []).slice();`,
    before: `    DATA = (window.ANIME_DATA || []).filter(function (x) { return x.d; });`,
  },
  {
    // 缺陷态：让空日期用空串直接参与 localeCompare，于是它比任何日期都小、霸占首位。
    // 只改「全部番剧」那条分支，不动 mineSort 分支：两者是独立实现，
    // 若把两处一起回退，就分不清到底哪一处被断言覆盖了。
    name: '「按时间」排序时首张卡片日期有效',
    after: `          var ad = String(a.d || '');
          var bd = String(b.d || '');
          if (!ad !== !bd) return ad ? -1 : 1;
          return ad.localeCompare(bd);
        });`,
    before: `          return String(a.d).localeCompare(String(b.d));
        });`,
  },
  {
    // 缺陷态：季度箭头在数据边界静默 return，用户点了没反应也没有任何解释。
    name: '季度箭头到数据边界时说清为什么没动',
    after: `      toast(delta > 0 ? '已经是数据里最新的季度了' : '已经是数据里最早的季度了');
      return;`,
    before: `      return;`,
  },
  {
    // 缺陷态：导入时无条件清零 deletedCorrupt，注释写「写不进就保持暂停」但代码没做到。
    // 磁盘上 DEL_KEY 还是损坏内容、内存里却认定墓碑可用，
    // 下次同步推空墓碑上去，别处删掉的条目全被拉回来。
    name: '导入时墓碑损坏的解除以「真的写进去」为前提',
    after: `          var delReset = false;
          try {
            localStorage.setItem(DEL_KEY, '{}');
            delReset = localStorage.getItem(DEL_KEY) === '{}';
          } catch (e2) { delReset = false; }
          if (delReset) {`,
    before: `          var delReset = true;
          try {
            localStorage.setItem(DEL_KEY, '{}');
          } catch (e2) { /* 忽略 */ }
          if (delReset) {`,
  },
  {
    // 缺陷态：removeItem 失败被吞掉，之后无条件报「已断开」。
    // 令牌其实还在磁盘上，刷新页面就自己连回来，而用户以为已经断开。
    name: '断开同步失败时不说「已断开」',
    after: `    try { localStorage.removeItem(GIST_KEY); } catch (e) { /* 下面统一回读判断 */ }
    var stillThere = true;
    try { stillThere = !!localStorage.getItem(GIST_KEY); } catch (e) { stillThere = true; }
    if (stillThere) {`,
    before: `    try { localStorage.removeItem(GIST_KEY); } catch (e) { /* 忽略 */ }
    var stillThere = false;
    if (stillThere) {`,
  },
  {
    // 缺陷态：saveMine 只亮横幅、成功时不撤，用户腾出空间重试成功后
    // 仍看到「改动暂不保存」，无法判断救回来没有。
    name: '清单写入失败后成功时，失败横幅能收起',
    after: `      clearStorageWarn('save');
    } catch (e) {`,
    before: `    } catch (e) {`,
  },
  {
    // 缺陷态：读失败静默返回 []，界面说「还没有保存的视图」，
    // 用户存一个新视图就把损坏但可抢救的原件整份覆盖。
    // 注入方式要真的复现「覆盖」——第一版写成 `return true`（谎报成功但不写），
    // 实测抓到的是 saidSaved，preserved 仍为 true，与注释描述的缺陷不是同一件事。
    // 去掉整个只读保护，让 saveViews 无条件写入，才是原缺陷的真实形态。
    name: '视图数据损坏时说明读失败且不覆盖原件',
    after: `    if (viewsCorrupt) return false;
    try { localStorage.setItem(VIEWS_KEY, JSON.stringify(arr.slice(0, VIEWS_MAX))); return true; }`,
    before: `    try { localStorage.setItem(VIEWS_KEY, JSON.stringify(arr.slice(0, VIEWS_MAX))); return true; }`,
  },
  // ---- 第十轮（2026-11-28）：兜底匹配把长查询词的归一化对每个条目各算一遍 ----
  {
    name: '超长搜索串 2000 字内不阻塞主线程',
    after: `      var t = compactToken(token);`,
    before: `      var t = compactText(token);`,
  },
  // ---- 第十二轮（2026-11-29）：默认季度与「本季」两份实现 ----
  {
    name: '默认视图落在最新季度',
    after: `    year: bootPeriod.y,
    season: bootPeriod.s,`,
    before: `    year: String(META.endYear || now.getFullYear()),
    season: String(SEASON_OF_MONTH[now.getMonth() + 1] || 1),`,
  },
  // ---- 第十三轮（2026-11-29）：同步配置损坏被当成「未配置」 ----
  {
    name: '同步配置损坏时说明原因并保留原件',
    after: `    if (syncCfgCorrupt) setSyncStatus('同步配置读取失败（原件已备份），重新填写令牌即可恢复', 'err');
    else if (cfg.lastSync) setSyncStatus('上次同步 ' + fmtTime(cfg.lastSync), 'ok');
    else setSyncStatus(cfg.token ? '尚未同步' : '未配置', '');`,
    before: `    if (cfg.lastSync) setSyncStatus('上次同步 ' + fmtTime(cfg.lastSync), 'ok');
    else setSyncStatus(cfg.token ? '尚未同步' : '未配置', '');`,
  },
  // ---- 第十四轮（2026-11-29）：`now` 是启动常量，跨季度边界后「本季」失效 ----
  {
    name: '跨过季度边界后「本季」指向最新季度',
    after: `    var end = META.endYear || new Date().getFullYear();
    var t = new Date();
    var year = t.getFullYear();
    var season = String(SEASON_OF_MONTH[t.getMonth() + 1] || 1);`,
    before: `    var end = META.endYear || now.getFullYear();
    var year = now.getFullYear();
    var season = String(SEASON_OF_MONTH[now.getMonth() + 1] || 1);`,
  },
  // ---- 第十六轮（2026-11-29）：加载期校正覆盖「弃番」并刷新更新时间 ----
  {
    name: '重新加载不改写弃番与最后更新时间',
    after: `      if (tot > 0 && (Number(ent.ep) || 0) >= tot && ent.s !== 'done' && ent.s !== 'drop') {
        ent.s = 'done';
        epFixed += 1;
      }`,
    before: `      if (tot > 0 && (Number(ent.ep) || 0) >= tot && ent.s !== 'done') {
        ent.s = 'done';
        ent.u = Date.now();
        epFixed += 1;
      }`,
  },
  // ---- 第十七轮（2026-11-29）：同步合并里同一条规则照样覆盖「弃番」 ----
  {
    name: '同步合并不改写弃番',
    after: `      if (total > 0 && ep >= total && status !== 'drop') status = 'done';`,
    before: `      if (total > 0 && ep >= total) status = 'done';`,
  },
  // ---- 第十八轮（2026-11-29）：超界进度只在两处收拢，加载与合并都漏了 ----
  {
    name: '加载时把超界进度收拢到总话数',
    after: `      var ep = Number(ent.ep) || 0;
      if (tot > 0 && ep > tot) {
        ent.ep = tot;
        ep = tot;
        epFixed += 1;
      }`,
    before: `      var ep = Number(ent.ep) || 0;`,
  },
  {
    name: '同步合并不接受超界进度',
    after: `      if (total > 0 && ep > total) ep = total;`,
    before: `      /* 缺陷态：合并处不设上限 */`,
  },
  // ---- 第十九轮（2026-11-29）：移出后仍在批量选择里，被「批量标记」复活 ----
  {
    name: '批量标记不会复活已移出的条目',
    after: `    if (bulkSel[id]) delete bulkSel[id];`,
    before: `    /* 缺陷态：移出后仍留在批量选择里 */`,
  },
  // ---- 第二十轮（2026-11-29）：备份提示只写月日，跨年时读成上周 ----
  {
    name: '跨年备份提示带年份',
    after: `    var sameYear = d.getFullYear() === new Date().getFullYear();
    el.textContent = '上次备份 ' + (sameYear ? '' : d.getFullYear() + '/') +
      (d.getMonth() + 1) + '/' + d.getDate();`,
    before: `    el.textContent = '上次备份 ' + (d.getMonth() + 1) + '/' + d.getDate();`,
  },
  // ---- 第二十一轮（2026-11-29）：导入无变化仍报「合并 N 部」 ----
  {
    name: '导入无变化时不报改动数',
    after: `          toast('导入完成：没有需要变更的内容' +
            (skipped ? '，跳过 ' + skipped + ' 条无效记录' : ''));`,
    before: `          toast(summary);`,
  },
  // ---- 第二十三轮（2026-11-29）：prefs 漏存搜索词，无 hash 打开时搜索丢失 ----
  {
    name: '无 hash 打开时搜索词一并恢复',
    after: `        t: state.theme,
        // 搜索词也是浏览状态的一部分：hash 里一直写着它（writeHash 会带 q），
        // applyStateMap 也会读它，只有这里漏了。于是「带 hash 刷新」能恢复搜索，
        // 「从桌面图标重新打开」（没有 hash，只能靠 prefs）就只剩筛选条件、搜索框空了——
        // 同一份状态，两个恢复入口给出不同结果。
        q: state.q`,
    before: `        t: state.theme`,
  },
  // ---- 第三十二轮（2026-11-29）：全库已就绪时无效 d= 永不结算，常驻地址栏 ----
  {
    name: '无效深链不打开、不留在地址栏',
    after: `        // 全库已就绪时这里就已经能判定「不存在」——顺手摘掉 d= 并提示
        var lost = setPendingDetail(wanted);
        render();
        if (wanted && byId.has(wanted)) openDetail(wanted);
        else {
          closeDetail();
          if (lost) detailMissingToast();
        }`,
    before: `        pendingDetail = wanted && !byId.has(wanted) ? wanted : null;
        render();
        if (wanted && byId.has(wanted)) openDetail(wanted);
        else closeDetail();`,
  },
  // ---- 第三十三轮（2026-11-29）：同步在途时改令牌，旧配置把新配置整份写回 ----
  {
    name: '同步在途时改写令牌不被旧配置写回',
    after: `    if (cfg.token !== token || (cfg.gistId || '') !== gistId) cfgEpoch += 1;`,
    before: `    /* 缺陷态：改令牌不递增世代号，在途回写会把新配置覆盖成旧的 */`,
  },
  {
    name: '同步世代号不写进配置存储',
    after: `    Object.defineProperty(cfg, '__epoch', { value: epoch, writable: true, configurable: true, enumerable: false });`,
    before: `    cfg.__epoch = epoch;`,
  },
  // ---- 第三十五轮（2026-11-29）：远端同步文件读不懂时按「空」处理，把对方内容整份覆盖 ----
  {
    name: '远端同步文件损坏时不覆盖远端',
    after: `      return parseRemotePayload(file.content);`,
    before: `      return parsePayload(file.content);`,
  },
  // ---- 第三十七轮（2026-11-29）：卡片动作后焦点掉回 body ----
  {
    name: '卡片动作后焦点留在原处（加入/集数/移出清空）',
    after: `      if (kind !== 'menu') keepCardFocus(actId, kind, actIndex);`,
    before: `      /* 缺陷态：render 之后不归还焦点 */`,
  },
  // ---- 第三十八轮（2026-11-29）：全库未就绪时把「目录没到」当成「条目不存在」 ----
  {
    name: '全库未就绪时导出备份不丢条目',
    after: `      return fullReady ? byId.has(id) : true;`,
    before: `      return byId.has(id);`,
  },
  // ---- 第四十二轮（2026-11-29）：CSV / Markdown 静默少导出 ----
  {
    name: '全库未就绪时 CSV / Markdown 说明少导出了几条',
    after: `    if (!missing) return '';
    return fullReady`,
    before: `    if (!missing) return '';
    return '';
    return fullReady`,
  },
  // ---- 第四十七轮（2026-11-30）：三个弹出菜单收起后焦点掉到 body ----
  {
    name: `「更多」/「视图」菜单 Esc 收起后焦点回到各自按钮`,
    after: `    if (restore && document.contains(restore) && restore.offsetParent !== null) restore.focus();`,
    before: `    /* 缺陷态：收起菜单不归还焦点 */`,
  },
  // ---- 第四十六轮（2026-11-30）：卡片菜单收起后焦点掉到 body ----
  {
    name: `卡片菜单 Esc 收起后焦点回到「⋯」按钮`,
    after: `    var hadFocusInside = cardMenu.contains(document.activeElement);`,
    before: `    var hadFocusInside = false;`,
  },
  // ---- 第四十八轮（2026-12-02）：另一个标签页改设置后本页不跟随 ----
  {
    name: `另一标签页改设置后本页跟着应用`,
    after: `    if (e.key === SETTINGS_KEY) {`,
    before: `    if (false && e.key === SETTINGS_KEY) {`,
  },
  // ---- 第四十七轮（2026-12-01）：全库加载失败时深链无声挂起 ----
  {
    name: `全库数据加载失败时，深链给出说明而不是静默`,
    after: `    if (pendingDetail) toast('全库数据加载失败，暂时无法打开链接里的番剧；可点「重新加载」后再试');`,
    before: `    /* 缺陷态：全库失败时深链无声挂起 */`,
  },
  // ---- 第四十六轮（2026-12-01）：另一个标签页断开后令牌被在途同步写回 ----
  {
    name: `另一标签页断开后本页在途同步不把 Token 写回`,
    after: `    if (e.key === GIST_KEY) {`,
    before: `    if (false && e.key === GIST_KEY) {`,
  },
  // ---- 第四十五轮（2026-11-30）：远端远期墓碑删掉本地条目 ----
  {
    name: `远端的远期墓碑不采信（本地条目不因此被删）`,
    after: `      if (ts > Date.now() + 864e5) return;`,
    before: `      /* 缺陷态：远期墓碑原样采信 */`,
  },
  // ---- 第四十四轮（2026-11-30）：本地手改的远期时间戳原样进界面 ----
  {
    name: '本机手改的远期加入时间也会被收拢（详情不出现未来年份）',
    after: `        t: Math.min(Number(v.t) || Date.now(), cap),`,
    before: `        t: Number(v.t) || Date.now(),`,
  },
  // ---- 第四十三轮（2026-11-30）：同步合并接受远期时间戳，条目被永久锁死 ----
  {
    name: '同步合并不接受远期时间戳（更新与加入时间都收拢）',
    after: `      var futureCap = Date.now() + 864e5;
      if (r.t > futureCap) r.t = futureCap;
      if (r.u > futureCap) r.u = futureCap;`,
    before: `      /* 缺陷态：远期时间戳原样收下 */`,
  },
  {
    name: '全库未就绪时导入备份不跳过有效条目',
    after: `          if (fullReady && !byId.has(id)) { skipped += 1; return; }`,
    before: `          if (!byId.has(id)) { skipped += 1; return; }`,
  },
  // ---- 第三十九轮（2026-11-29）：全库到达后不重算打开中的详情 ----
  // 修复位置在第四十一轮收进了 render() 末尾（详情读的也是 DATA/myMap，与列表同源），
  // 所以这一行同时罩着「全库到达」与「另一标签页改清单」两条断言：打红时会连带。
  {
    name: '全库到达后，打开中的详情重算「上一部/下一部」',
    after: `    if (modalId) renderDetail(modalId);`,
    before: `    /* 缺陷态：render() 不重算打开中的详情 */`,
  },
  // ---- 第四十一轮（2026-11-29）：长按用例改轮询后，仍必须能被「长按失效」打红 ----
  {
    name: '长按卡片可快速修改追番状态',
    after: `      lastLongPress = Date.now();
      suppressClick = true;
      pressOrigin = null;
      openCardMenu(card);`,
    before: `      /* 缺陷态：长按到点也不弹菜单 */`,
  },
];

// 单次 verify 的上限：verify 自带 8 分钟看门狗，这里留一倍余量；
// 超时就杀掉整棵进程树并返回失败，否则 promise 永不 settle、finally 不执行，
// index.html 会停在补丁态，verify 子进程还会占着 8788 端口与浏览器锁。
const RUN_TIMEOUT_MS = 16 * 60 * 1000;
function killTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill('SIGKILL');
    }
  } catch { /* 已退出 */ }
}
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: ROOT, shell: process.platform === 'win32', ...opts });
    let out = '';
    let done = false;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
    const timer = setTimeout(() => {
      killTree(child);
      finish({ code: -1, out: out + '\nRUN-TIMEOUT 超过 ' + Math.round(RUN_TIMEOUT_MS / 60000) + ' 分钟' });
    }, RUN_TIMEOUT_MS);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('error', (e) => finish({ code: -1, out: out + '\nRUN-ERROR ' + e.message }));
    child.on('close', (code) => finish({ code, out }));
  });
}

async function main() {
  let original = await fs.readFile(HTML, 'utf8');

  // 上次被打断留下的备份：先用它把 index.html 还原，再判断「缺陷态」。
  // 强杀/关窗/断电时内存里的原文明明还有一份（BAK），不还原就只能靠人工
  // git checkout —— 而人工往往不知道文件已经被改过。
  let bak = null;
  try { bak = await fs.readFile(BAK, 'utf8'); } catch {}
  if (bak != null && bak !== original) {
    await writeAtomic(HTML, bak);
    original = bak;
    console.error('!! 检测到上次运行遗留的 ' + path.basename(BAK) + '，已把 index.html 还原到备份内容');
  }

  // 开工前自检：上次运行是不是被中断、把 index.html 留在了「缺陷态」？
  //
  // 这不是假想的场景——实测发生过：一次 --only=A,B,C 跑到一半被 SIGTERM 掐断，
  // 文件停在 patch 后的状态；下一次运行时把它当成了「原文」，改完又「还原」回去，
  // 于是修复代码被静默吞掉，而验收因为走的是另一条分支仍然是绿的。
  // 这种损坏极难发现（diff 里只剩注释、代码不见了），所以必须在入口拦住。
  const stuck = CASES.filter((c) => original.indexOf(c.after) < 0 && original.indexOf(c.before) >= 0);
  if (stuck.length) {
    console.error('!! index.html 似乎停在上次反向验证的「缺陷态」，拒绝运行。');
    console.error('   命中：' + stuck.map((c) => c.name).join('、'));
    console.error('   请先用 git diff 检查并恢复这些片段，再重跑本脚本。');
    process.exitCode = 1;
    return;
  }

  const results = [];
  // 进程被外部掐断（SIGTERM/SIGINT）时，上面的 try/finally 不会执行，
  // index.html 会留在缺陷态。实测踩过这个坑：一次 --only=A,B,C 跑到一半被
  // SIGTERM 终止，文件停在 patch 后的状态，下一次运行把它当成「原文」，
  // 于是修复代码被静默吞掉。这里注册一次性还原钩子兜住这种中断。
  const restoreOnSignal = (sig) => {
    process.on(sig, () => {
      // 信号处理器里不能 await，用同步 API 尽力还原
      try {
        const now = fsSync.readFileSync(HTML, 'utf8');
        if (now !== original) {
          fsSync.writeFileSync(HTML, original, 'utf8');
          console.error('\n!! 收到 ' + sig + '，已把 index.html 还原到本次运行前的状态');
        }
      } catch (e) { /* 尽力而为 */ }
      process.exit(1);
    });
  };
  restoreOnSignal('SIGTERM');
  restoreOnSignal('SIGINT');
  restoreOnSignal('SIGHUP');
  if (process.platform === 'win32') restoreOnSignal('SIGBREAK');

  // 打补丁前先把原文落盘（原子写）：后面每一轮都从这份备份还原，
  // 进程被强杀也能靠下一次启动自动还原。
  await writeAtomic(BAK, original);

  // --only=关键词 只跑名称包含该关键词的 case：单条排查时不必等整套 16 分钟
  // 支持逗号分隔多个关键词（--only=A,B），方便按批次反向验证而不用开并行
  // ——每个 case 都会改写 index.html，并行必然互相踩踏。
  // 关键词里有空格时 shell 会把它拆成多个参数（`--only=无 hash 打开时` → `--only=无`
  // + 两个位置参数），assertFlags 会把多余参数当错误直接拒绝，不按前缀猜。
  assertFlags({ prefixes: ['--only='] });
  const onlyArg = process.argv.find((a) => a.indexOf('--only=') === 0);
  const only = onlyArg ? onlyArg.slice('--only='.length) : '';
  const keys = only ? only.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const cases = keys.length
    ? CASES.filter((c) => keys.some((k) => c.name.indexOf(k) >= 0))
    : CASES;
  // --only 拼错/改名后一条都不匹配时，空循环会输出「合计 0 条，异常 0 条」并
  // exit 0——看起来像「反向验证通过」，实际一条都没跑。
  if (keys.length && !cases.length) {
    await fs.rm(BAK, { force: true });
    console.error(`--only=${only} 没有匹配任何用例（共 ${CASES.length} 条），请检查拼写。`);
    process.exitCode = 2;
    return;
  }

  // 反向验证的前提是「未打补丁时目标断言确实是 PASS」。否则整条链路坏掉
  // （数据缺失/页面脚本报错）时 verify 全量 FAIL，每个 case 都会看到目标行 FAIL，
  // 被判成「判别力已验证」并 exit 0——这是最危险的一种假绿。
  // 基线只跑一次，结果复用到所有 case（每条都跑基线会把耗时翻倍且没必要）。
  console.log('\n先跑一次未打补丁的验收作为基线…');
  const baseRun = await run('node', ['scripts/verify.mjs']);
  const baseLines = baseRun.out.split(/\r?\n/);
  const baseTotal = (baseLines.find((l) => /^结果：/.test(l.trim())) || '').trim();
  const baseFailLine = (baseLines.find((l) => /^失败项：/.test(l.trim())) || '').trim();
  if (baseRun.code !== 0 || !baseTotal) {
    await fs.rm(BAK, { force: true });
    console.error('!! 基线验收没有正常跑完（'
      + (baseRun.code === 0 ? '输出里没有结果行' : '退出码 ' + baseRun.code)
      + '），反向验证结论不可信，已中止。');
    if (baseTotal) console.error('   ' + baseTotal);
    if (baseFailLine) console.error('   ' + baseFailLine);
    process.exitCode = 1;
    return;
  }
  console.log('基线：' + baseTotal + (baseFailLine ? '\n' + baseFailLine : ''));

  for (const c of cases) {
    if (original.indexOf(c.after) < 0) {
      results.push({ name: c.name, status: 'SKIP-未找到修复后片段' });
      continue;
    }
    // 基线里这条断言必须存在且为 PASS：否则「改坏后 FAIL」证明不了任何东西
    const baseLine = baseLines.find((l) => l.indexOf(c.name) >= 0 && /^(PASS|FAIL)/.test(l.trim()));
    if (!baseLine || !/^PASS/.test(baseLine.trim())) {
      results.push({
        name: c.name,
        status: 'BAD-基线未PASS',
        line: (baseLine || '（基线输出未找到该断言行）').trim(),
        total: baseTotal,
        failedNames: '',
        tail: '',
      });
      continue;
    }
    const patched = original.replace(c.after, c.before);
    await writeAtomic(HTML, patched);
    let out = '';
    let conflicted = false;
    try {
      const r = await run('node', ['scripts/verify.mjs']);
      out = r.out;
    } catch (e) {
      out = 'RUN-ERROR ' + e.message;
    } finally {
      // 还原前先看文件还是不是我们打的那个补丁：运行期间被用户/其它脚本改过
      // 就既不覆盖也不报 YES，把冲突说清楚（备份留在 BAK 供人工取回）。
      let now = null;
      try { now = await fs.readFile(HTML, 'utf8'); } catch {}
      if (now === patched) {
        await writeAtomic(HTML, original);
      } else if (now !== original) {
        conflicted = true;
        console.error(`!! ${c.name}：运行期间 index.html 被外部修改，跳过还原；原文备份在 ${path.basename(BAK)}`);
      }
    }
    // 该断言行以 FAIL 开头即说明反向验证成功
    const lines = out.split(/\r?\n/);
    const line = lines.find((l) => l.indexOf(c.name) >= 0 && /^(PASS|FAIL)/.test(l.trim()));
    const totalLine = lines.find((l) => /^结果：/.test(l.trim()));
    // 带上「失败项：」那一行：缺陷态下常有**连带失败**（同一根因的后果），
    // 只看目标行 FAIL 无法区分「精准命中」与「顺手把别处也打挂了」。
    // 若连带的是同一根因的后果，属正常；若打挂的是毫不相关的断言，
    // 说明这些断言之间存在隐式依赖，得先修掉再谈反向验证有效。
    const failLine = lines.find((l) => /^失败项：/.test(l.trim()));
    const failed = line ? /^FAIL/.test(line.trim()) : false;
    results.push({
      name: c.name,
      status: conflicted ? 'BAD-外部修改冲突' : (failed ? 'OK-已FAIL' : 'BAD-仍PASS'),
      line: (line || '（未在输出中找到该断言行）').trim(),
      total: (totalLine || '').trim(),
      failedNames: (failLine || '').trim(),
      tail: line ? '' : out.split(/\r?\n/).filter((l) => l.trim()).slice(-25).join('\n'),
    });
  }

  // 确认文件已还原
  const restored = await fs.readFile(HTML, 'utf8');
  console.log('\n===== 反向验证结果 =====');
  results.forEach((r) => {
    console.log(`${r.status.padEnd(20)} ${r.name}`);
    if (r.line) console.log(`    ${r.line}`);
    if (r.total) console.log(`    ${r.total}`);
    if (r.failedNames) console.log(`    ${r.failedNames}`);
    if (r.tail) console.log('    ---- 输出尾部 ----\n' + r.tail.split('\n').map((l) => '    ' + l).join('\n'));
  });
  console.log('文件已还原:', restored === original ? 'YES' : 'NO');
  const bad = results.filter((r) => r.status !== 'OK-已FAIL');
  // 全部干净还原才删备份；有冲突/未还原时保留，供人工取回原文。
  if (restored === original && !bad.some((r) => r.status === 'BAD-外部修改冲突')) {
    try { await fs.rm(BAK, { force: true }); } catch {}
  } else {
    console.error(`!! 备份保留在 ${path.basename(BAK)}`);
  }
  console.log(`\n合计 ${results.length} 条，反向验证成功 ${results.length - bad.length} 条，异常 ${bad.length} 条`);
  process.exitCode = bad.length ? 1 : 0;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
