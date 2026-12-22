# STATUS

- 状态：已完成
- 一句话说明：本地优先的番剧浏览与追番清单，内置 Bangumi 1990–2026 季度数据；暖纸电视报风格，本季番组表为七栏放送表。
- 在线地址：<https://xyykmkefke.github.io/bangumi-anime-library/>
- 当前版本：v1.6.79

## 当前进度

- [x] 2026-12-22 R8 补测：行内「＋想看」chip 此前只被断言过 `.mark`（而 quickWant 行已不输出 `.mark`），对加入/取消/撤销/焦点/几何零覆盖。本轮补 4 条端到端断言（加入、取消+撤销恢复、不误触开详情、roving 只留 1 个 Tab 停靠点 + 前 20 行 chip 基线无锯齿），断言均可真红（verify 235→239/239，截图 `frontend-opt/evidence/ux-walkthrough-20261222/r8-bg/`）。
- [x] 2026-12-22 R6 收口：全库检索行内「＋想看」chip 绝对定位到行右上角，消除长标题行被 `margin-left:auto` 挤到第二行导致的锯齿行高；勾选态去掉 `.mark` 双表达（状态只由 chip 承担）。本季七栏 / 我的番剧零改动（verify 235/235，截图 `frontend-opt/evidence/audit-round3-20261221/r6/`）。
- [x] 2026-12-21 R5-B 收口：全库检索（`#grid`）行内快速「＋想看」三态 chip（未收藏「＋想看」/已收藏朱红勾选可取消，点击带 toast + 8000ms 撤销）；本季七栏番组表与「我的番剧」不受影响（verify 235/235，截图 `frontend-opt/evidence/audit-round3-20261221/r5b/`）。
- [x] 2026-12-21 R4-F 收口：栏头减重（顶边归零、只留底边 1px）、页脚左对齐 + 版本行尾 + `│` 分隔、toast 2000ms / 撤销 8000ms、无结果空态对齐 sibling（verify 235/235，截图 `frontend-opt/evidence/audit-round3-20261221/r4f/`）。
- [x] v1.6.79 设计升级 2：常显同步状态按钮 + 集数 +1 撤销/完结提示（verify 235/235）。
- [x] v1.6.78 设计升级 1：放送周刊编辑感（gap 14 / 移动工具条 / 栏头朱红刻线，APCA 0/953）。
- [x] v1.6.77 商业质感试点 Phase 3（视觉 P0–P2 + 体验 UX-01…32）：对比度、原生 select 重绘、命中区、hover 收进细指针媒体查询、硬编码色归零、筛选折叠、IME 组词守卫、分帧渲染。
- [x] 2026-12-21 现代克制改版（规范 `frontend-opt/specs/modern-ux-20261221.md` §3.5）。

## 2026-12-22 R8 补测（行内「＋想看」chip 的真行为断言）

- 缺口：R5 落地…的 chip 在 R6 修过折行锯齿，但 `verify` 只查 `.mark`（quickWant 行已不输出 `.mark`），chip 的**加入 / 取消 / 撤销 / 焦点 / 几何**完全没断言。本轮在 `scripts/verify.mjs` 补 4 条真行为断言。
- ① 加入：切到全库检索干净 240 行，取第一行未收藏 `.quickwant` 点击 → 断言 `aria-pressed="true"`、chip 含 `.on`、`aria-label` 含「取消」、`localStorage` 对应 entry `s==='want'`。**构造失败**：把 `quickWant` 分支恢复成只输出 `.mark`（不给 `.quickwant.on`/`aria-pressed`），或 `quickWant()` 写成不落库 → 变红。
- ② 取消 + 撤销恢复：再点一次 → 断言 `aria-pressed="false"` 且文案回到「＋想看」、entry 已移除；点 toast「撤销」→ 断言又变 `aria-pressed="true"` 且 entry 回来。**构造失败**：把 `quickWant()` 已收藏分支写成只渲染不落库，或 toast 撤销回调不 `restoredEntry` → 第二段变红。
- ③ 不误触开详情：点 chip 后断言详情面板 `#program` 仍 `hidden`、`location.hash` 未变成 `#d=` 详情路由。**构造失败**：去掉 `data-act` 委托里的 `return`（落到行点击 `openDetail`），或把 chip 改成 `<a href="#d=…">` → 变红。
- ④ roving + 基线：断言全库 240 行里带 `tabindex="0"` 的 chip 恰 1 个、其余 239 个为 `-1`（roving 跟 `.row-link` 走）；并断言前 20 行 chip 的 `getBoundingClientRect().top` 相邻差 **max-min ≤ 4px**（chip 绝对定位在行右上角 `top:8`，其 top 差即行间距；桌面 1440 实测 `span=0.0` 全部 77px）。**构造失败**：删掉 `syncQuickTabs`（roving 全 -1 或全 0）；或回退 R6 的绝对定位（chip 回 flow，长标题行把它挤到第二行 → top 跳变、span 增大）→ 变红。
- 口径说明：基线取 **chip 自身 top 差**而非行高差——chip 绝对定位后其 top 直接反映「chip 基线是否跳」，比行高更贴合「锯齿」现象；桌面视口下 240 行实测零锯齿（0.0px），长标题行因 `line-clamp:2` + 封面 60px 主导行高，不再带来行高抖动。
- 5 态核对（只读）：`want/doing/hold/done/drop`（想看/在看/搁置/看完/弃番）在 `.mark`（`rowHtml` 用 `STATUS[entry.s]`）、分组（`mineGroupsHtml` 遍历 `STATUS_ORDER`）、状态面板（`statusOpts` 遍历 `STATUS_ORDER`）、筛选（`holdBtn` + `state.status` 过滤）、导出（CSV/MD 用 `STATUS[e.s]`）五处**均含 `hold`，无缺失**，本轮无需补源码。
- 收尾：目标行点击 chip 复位成未收藏，避免新加入的「想看」排进 `STATUS_ORDER` 首组抢占后续用例的 `rows[0]`（否则会误伤「行内可直接输入已看集数」）。
- 门禁：`check-csp` OK（2 内联脚本，未改内联脚本）；`check-data` 问题 0；`npm test` PASS；`doctor` 46 通过 / 2 警告（未提交 + 缺 tag，发布前预期）/ 0 错误；`verify` **239/239**。截图：`frontend-opt/evidence/ux-walkthrough-20261222/r8-bg/`（`r8-1-added` / `r8-2-undone` / `r8-3-rows-baseline`）。

## 2026-12-22 R6 收口（行内「＋想看」chip 绝对定位 / 勾选态去双表达）

- 范围：只动全库检索视图（`rowHtml(x,{quickWant:true})` 生成的行，新增 `.row.qw` 类）；本季七栏番组表（`#schedule`）与「我的番剧」（`tools:true`）**不含 `.qw`，零改动**，行节距 79 实测不变（`#schedule` 行高 77/78）。
- 问题 1（行高锯齿）：根因是 ≤640 的 `#grid .row{flex-wrap:wrap}`（为「我的番剧」工具条换行而设）会让 flow 内、带 `margin-left:auto` 的 chip 在长标题把 `.row-main` 撑宽时折到第二行，行高在 66/110 间交替。**修法**：把 chip 取出 flex 流，绝对定位到行右上角（`#grid .row.qw{position:relative;flex-wrap:nowrap}` + `#grid .row.qw .quickwant{position:absolute;top/right:8px（触屏 10px）}`），并在 `.row-main` 右侧留 rail（`padding-right` 桌面 68 / 触屏 76，配合 `box-sizing:border-box` + `flex:1 1 auto;min-width:0`，让 `.row-main` 收缩而不是被 padding 撑宽后折行）。选择器一律带 `#grid` 前缀（`1,x,0`）——纯 `.row.qw`（`0,2,0`）压不过 `#grid .row`（`1,1,0`）的 `flex-wrap:wrap`。
- 行高实测（390）：**改前**（R5 HEAD）`{77:198, 129:29, 197:8, 198:4}`——chip 折行造成 129/197/198 三类锯齿行，最大落差 121px；**改后** `{77:218, 78:8, 79:1, 97:13}`。短标题行稳定 77–79（落差 ≤2px）；仅 13 行为 97px，均是**真两行标题**（如「攻壳机动队 STAND ALONE COMPLEX」`titleH 65`=2 行），属内容固有、非 chip 抖动。桌面 1440 全部 77px。320 同形。标题仍走既有 `line-clamp:2` 截断、无「露半截」、`scrollWidth==innerWidth` 无横向溢出。
- 问题 2（勾选态双表达）：点击后行尾曾同时出现 `.mark`「想看/在看」文字（朱红 700）与 `.quickwant.on` 的朱红圆勾 ✓。**修法**：`rowHtml` 在 `opts.quickWant` 时不再输出 `.mark`（`var mark = opts.quickWant ? '' : …`），状态只由 chip 承担——未收藏「＋想看」/已收藏朱红圆勾 ✓（状态词仍在 `aria-label`/`title`），同一状态只出现一次。非 quickWant 视图（本季 / 我的番剧）的 `.mark` 行为不变。撤销后恢复「＋想看」（实测 390/320/1440：点击后 `marks:0,onChips:1`，撤销后 `on:false,label:"＋想看"`）。
- 对比度（`npm run audit` 纸色主题 123 组去重组合全过，0 不达标）：chip 文字 `--ink`、描边 `--rule-field`（非文本≥3）、勾选态 `--vermilion` 6.9:1，未新增硬编码色（0）。命中区桌面 ≥24 / 触屏 ≥44。Tab roving 不变：仍只有 1 个 `.quickwant` 进 Tab 序列（`syncQuickTabs` 跟随 `.row-link` 的 tabIndex）。
- verify 断言调整（235 不变，理由）：全库检索行收藏状态从 `.mark` 迁到 chip，两处断言随之改口径——① 「全库检索页显示已收藏状态标记」改为读取 `.quickwant.on` 的 `aria-label` 含「想看」；② 「只看已收藏可收窄并恢复列表」的「每行都有收藏标记」由 `querySelector('.mark')` 改为 `querySelector('.quickwant.on')`。「我的番剧」「番组表」的 `.mark` 断言不受影响（那两处仍输出 `.mark`）。
- 门禁：`check-csp`（改内联脚本后 `--write` 同步哈希，2 内联脚本 OK）；`check-data` 问题 0；`npm test` PASS；`doctor` 46 通过 / 2 警告（未提交 + 缺 tag，发布前预期）/ 0 错误；`verify` **235/235**；`audit` 123/123。截图与实测：`frontend-opt/evidence/audit-round3-20261221/r6/`（`m390/m320/d1440` 的 `-all-list` / `-checked` / `-undone`，及 `m390-schedule` 对照）。

## 2026-12-21 R5-B 收口（全库检索行内快速「＋想看」）

- 范围：只给 **全库检索视图（`#grid` 的 all 分支）** 的行加行内 chip（`rowHtml(x, {quickWant:true})`）；本季七栏番组表（`#schedule`，`axis:'w'`）与「我的番剧」（`tools:true`）**不传**，两处完全不动。
- 位置与三态：chip 是 `.row` 最后一个 flex 子项（封面 → `.row-main`[标题/点线/meta] → chip）。**未收藏** = 「＋想看」（`＋` + 想看）；**已收藏**（想看/在看/看完/弃番）= 朱红圆勾 `✓`（状态文字由既有的 `.mark` 承担，避免「想看 想看」重复），点击可取消。未挤断标题：标题仍走 `.row-title` 的 `line-clamp` 截断。
- 存储复用：`quickWant(id)` 只用既有 `newEntry` / `markDeleted` / `clearDeleted` / `restoredEntry` / `saveMine` / `render`，**不新建任何 key**；加入/取消两个方向都走 `toast` 的撤销按钮（8000ms 窗，撤销即反向操作，含墓碑成对写入）。点击走既有 `listRoot` 事件代理（`data-act="quickwant"`），不触发开详情。
- 命中区：桌面 64×24（`--hit-desk`，≥24×24）；触屏/≤768 抬到 70×44（`--hit-touch`，≥44×44）。键盘：`<button>` 原生 Enter/Space 激活；chip 走与 `.row-link` 一致的 roving tabindex（`decorateRows`/方向键同步），全库 240 行不会多出 240 个 Tab 停靠点，`:focus-visible` 用全站 `2px accent` 外描边。
- 对比度（`npm run audit` 纸色主题 123 组去重组合全过，0 不达标）：未收藏文字 `--ink` 15.4:1、描边 `--rule-field` 3.12:1（非文本≥3）；已收藏 `--vermilion` 文字/描边 6.90:1、浅朱底 `--vermilion` 6.07:1。新增颜色全部走既有 token / `color-mix(var(--…))`，硬编码色 0。
- 密度：**本季七栏未受影响**——`#schedule` 零 chip、行节距实测恒为 79（桌面），一屏 8 条结构不变。全库列表行高可略增：390/320 下长标题行的 chip 靠 `margin-left:auto` 折到本行右端（标题保留整行宽度），短标题行 chip 内联右置；实测 390/320 `scrollWidth == innerWidth`（无横向溢出）、`clipped 0`（无「露半截字」）、标题与 meta 均无重叠。
- 门禁：`check-csp`（`--write` 同步哈希后 OK，2 内联脚本）；`check-data` 问题 0；`npm test` PASS；`doctor` 46 通过 / 2 警告（未提交 + 缺 tag，发布前预期）/ 0 错误；`verify` **235/235**；`audit` 123/123 组合通过。截图与实测 JSON：`frontend-opt/evidence/audit-round3-20261221/r5b/`（`d1440-all-list` / `d1440-after-click-toast` / `m390-all-list` / `m320-all-list` / `d1440-season-unchanged`）。

## 2026-12-21 R4-F 收口（栏头减重 / 页脚对齐 / toast 与空态契约）

- 栏头减重：`.schedule .col-head`（及 `.mgroup .col-head`）显式 `border-top: 0`，只保留 `border-bottom: 1px var(--rule-soft)`；栏头计算胶囊、朱红左刻线不变。实测七栏栏头 `borderTop 0px / borderBottom 1px`、`height 35.2px`、`top` 全等 → 不再连成 2px 重横带，栏头高度不增加。**说明**：v1.6.78「朱红刻线」一段（末段覆盖 `border-left/bottom`）已使顶边实际为 0，本次显式归零锁定意图、防止重排回潮。
- 页脚对齐：`footer` 改 `text-align: left`，`.foot-row` `justify-content: flex-start`，与内容左缘同轴（桌面首 span 左缘 80 = 内容左缘 80；移动 14 = 14）。分隔符统一 `│`（`::before` 注入、`--ink-2`、opacity .7，替换旧 `border-left`）；版本号 `.foot-row > span[title="项目版本"]` 推至行尾（桌面右缘 1360≈footer 1380-20；移动 376≈390-14），窄屏 `scrollW = innerW` 不溢出。
- toast 契约：普通提示 1800ms → **2000ms**，带撤销窗 5000ms → **8000ms**（与 cyber / light-novel 一致）；位置保持底部居中 + `safe-area-inset-bottom`（`.toast` 规则未动）。verify 断言「撤销条到期自动收起」由 `sleep(5400)` 改为 `sleep(8500)`（窗口 5s→8s 的必然更新）。
- 无结果空态：结构 `<b>标题</b> + <span class="empty-text">一句说明</span> + .empty-actions（放宽候选，含条数）+ #resetFilters`，与 galgame / light-novel 逐字一致；居中（axis center）、`heightFrac 0.32` 非满屏。**未改筛选逻辑**（`emptyRecoveryActions` / `renderEmptyRecovery` 原样）。
- 门禁：`check-csp` OK（2 内联脚本）；`check-data` 问题 0；`npm test` PASS；`doctor` 46 通过 / 2 警告（未提交 + 缺 tag，均为发布前预期）/ 0 错误；`verify` 235/235。
- 密度硬约束未动：桌面一屏 8 条、行节距 79/77/78、缩略图 40px、meta 11–12px 全部保持（栏头 height 35.2px 不变，未引入新行高）。

## 2026-12-21 现代克制改版（规范 `frontend-opt/specs/modern-ux-20261221.md`）

- 裁决登记：**放宽零圆角 / 无阴影 / 无过渡、收敛线色**——旧「报纸改版」的零圆角、线代卡片、2px 重黑线让位于「可访问性硬底线 > 现代克制 > 题材身份」。保留暖纸（`#f4f1ea` / `#ebe7dd`）、衬线刊名、七栏放送表信息架构、行节距与首屏条数。
- 解锁全局清零：`styles.css` 顶部 `*, *::before, *::after` 移除 `border-radius: 0` / `box-shadow: none` / `backdrop-filter: none` 的 `!important`，只保留装饰性 `background-image: none !important`；占位纸纹（`.row .thumb::before` / `.detail-cover::before`，更高特异性 + 同等 `!important`）与封面 `<img>` 逐条复核不受影响。
- 圆角与层次：行 / 卡 8–10、封面 5、控件 8、小件 6、胶囊 999、弹层 / 面板 12；两层极浅阴影（`--shadow-1` / `--shadow-2`）；行 / 卡 hover 浅底 + 极浅阴影 + 抬 1px，`--ease: cubic-bezier(.2,0,0,1)`、`--dur-1: 140ms`、`--dur-2: 220ms`。
- 线色降噪：`--rule` 退到 `--rule-soft` 级；七栏取消列间竖线，改 7 张圆角轻卡（`gap: 8px`、1px 浅边）；栏头去掉 h3 默认大边距，改圆角浅底块 + 圆角计数胶囊；`.mgroup` 改浅卡；`.help-panel` / `.more-panel` / `.searchhist` 去 2px / 3px double 重线。
- 筛选条收敛：`.searchbar` 改 flex，桌面（≥1024 宽）搜索框与筛选同一行（1440/1280 首行 1 行、筛选 1 行，块高 98 → 58px）；≤768 仍为「搜索行 + 筛选开关行」两行（114px 不变）；`#filters` 折叠逻辑与 `#filterToggle` 行为未改。
- 交互基线（T1–T12）：
  - T1 动效 token 落到 `:root`；全部可交互控件有 140ms 过渡；`prefers-reduced-motion: reduce` 统一降为 0.01ms。
  - T2 按钮 hover 底色 / 边界强化、active `scale(.98)`；行 / 卡 hover 底色 + 阴影 + 抬 1px；`-webkit-tap-highlight-color: transparent` 与触屏 `:active`。
  - T3 `:focus-visible` 统一 `2px solid var(--accent)`、`outline-offset: 2px`（行内标题保留 `-2px` 内描边，避免被相邻行盖住）。
  - T4 帮助 / 设置 / 同步弹窗圆角 12 + 遮罩淡入 + 面板 `translateY(8px)` 220ms；Esc、点遮罩、锁 `body` 滚动（`body.modal-open`）、归还焦点沿用并补齐；节目单为版面抽屉，按既有验收约定不锁背景、不设焦点陷阱，改圆角 + 淡入 + 左侧浅阴影。
  - T5 搜索框有值时出清除按钮（×，避开原生取消按钮）；`/` 聚焦搜索；Esc 清空并失焦（空值 + 历史面板展开时 Esc 一并收起）；无结果空态保留放宽建议与清除动作。
  - T6 吸顶报头滚过 8px 加细分隔 + 极浅阴影（`header.is-scrolled`）。
  - T7 空态去掉满屏 `min-height`，改紧凑居中（标题 + 说明 + 动作）。
  - T8 保留 `/`、`?`、Esc 关最上层、方向键导航；本项目无 `Ctrl/Cmd+K` 命令面板，未新增。
  - T9 触屏命中 ≥44、输入 ≥16、safe-area 保留；新增清除按钮在触屏为 44×44。
  - T10 桌面首屏 = 刊头 1 行 + 版次行 + 结果条；移动首屏控件仍为既有两行结构（未增加行数）；低频入口仍在「更多」。
  - T11 toast 改居中浮动短卡（圆角 12、极浅阴影、z 75，高于节目单、低于弹窗），约 1.8s 消失、带撤销 5s 不变，不占满屏宽。
  - T12 视图 / 页签 / 筛选结果变更加 140ms 淡入（`.view-enter`），翻版保留原有 240ms 动效。
- 实测（`audit-rules`）：d1280 / m1024 / m390 / r320 的 `<12px` 0、`overflowPx` 0；桌面 `<24px` 0、移动 `<44px` 0；桌面一屏完整 8 条、首行 202px（改前 225px），行节距桌面 79 / 移动 77 / 320 78 与改前一致；390 仍为 7 条完整 + 第 8 条露头，320 仍 4 条完整 + 第 5 条露头。
- 对比度：`npm run audit -- --check` 纸色主题 119 组去重组合全部通过（0 不达标）；toast 改为浅底深字以满足隐藏态审计与实际对比。
- 硬约束：未改 `data/`、未新增依赖 / webfont、未改 URL 契约与 localStorage key；新增颜色全部走既有 token / `color-mix(var(--…))`，`static-audit` 硬编码色 0、重排过渡 0、不安全 hover 0、`!important` 9 → 6。
- 门禁：`check-csp` OK（2 个内联脚本）；`check-data` 问题 0；`npm test` PASS；`doctor` 46 通过 / 2 警告 / 0 错误（未提交前警告与缺 tag 警告）；`verify` 235/235；`audit-rules` 四视口无回归。截图见 `frontend-opt/evidence/modern-ux-20261221/after/bangumi/`。
