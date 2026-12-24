# STATUS

- 状态：已完成
- 一句话说明：本地优先的番剧浏览与追番清单，内置 Bangumi 1990–2026 季度数据；暖纸电视报风格，本季番组表为七栏放送表。
- 在线地址：<https://xyykmkefke.github.io/bangumi-anime-library/>
- 当前版本：v1.6.79

## 当前进度

- [x] 2026-12-22 复查 H06 收口：瓦片 `＋想看`/`＋1` 与行链接拉开 ≥8px + 修 Tab 顺序撕裂 + 硬编码色归零：体验探针（`recheck3`）新抓两条 P1——①`mobile-390` 有 219 对相邻热区边缘间距 <8px，全是新增的未收藏瓦片 `button.tilewant:＋想看`（右缘）与 `a.row-link:<番名>`（左缘）仅隔 **4px**：单栏宽屏下瓦片是 flex 行、`row-link` 铺满整行，药丸压在标题链接边缘，用户点歪就把「加入想看/＋1」误点成「打开详情」。修法：仅把触屏媒体查询里 `.tileplus`/`.tilewant` 的 `left` 由 `6px` 收到 `0`（靠齐封面左缘），命中框仍 44×44、行高/密度/一屏 8 条/行节距 79 全不变，与标题链接拉开 ≥8px（探针口径：挤 219→**0**）。②1 处 Tab 顺序撕裂：`button.tilewant`（DOM 在 `row-main` 之前、视觉在标题下方 y=311）先于 `a.row-link`（视觉在上 y=280）被 Tab 到。修法：把 `tileplus` 在 `rowHtml` 里移到 `row-main` **之后**——绝对定位不受同级 DOM 顺序影响，位置不变，但 DOM 序=视觉序，Tab 先标题后药丸（撕裂 1→**0**，整表 Tab 停靠点不增）。顺带 P2 G04：`.tp-glyph` 的 `box-shadow: rgba(20,18,12,.1/.2)` 两处硬编码改用 `var(--shadow-1)` 与 `color-mix(in srgb, var(--ink) 18%, transparent)`（绑 var，非硬编码；硬编码色 2→**0**）。验收（复跑探针 `recheck3-20261222/fix-h06`）：热区拥挤 0、阅读顺序撕裂 0、硬编码色 0、verdicts 空；结构 `firstCol=8`/`pitch=79`/`overlaps=false`；功能 `＋1` ep+1 且计数同步、`＋想看`→`.ep-ready`+`.tileplus` 出现+`s=want`+toast；`check-csp --write` 重算哈希、`check-data` 0 问题、`test` PASS、`doctor` 45/3/0、`verify` **243/243**。截图 `frontend-opt/evidence/recheck3-20261222/fix-h06/`（390 触屏 / 1440 桌面 / 08-dark-390 暗色）。

- [x] 2026-12-22 瓦片 `＋1` 桌面常显 + 未收藏瓦片「＋想看」：体验复查判「几乎发现不了」——桌面 `.tileplus` 默认 `opacity:0`、只在 hover/focus 浮现，且只对已收藏（`.ep-ready`）番渲染，未收藏番根本没入口。本轮：①桌面 `.tileplus` **常显**（默认 `--ink-2` 文字 + 低对比边框 + 纸色小药丸，克制；hover/focus 切正文墨色 + 边框加深提亮，不再是从无到有闪现），不再用整颗 `opacity:.55` 淡出（那会把文字对比压到 ~3.9:1 不达标，改用次级墨色既克制又稳过 4.5）；②未收藏瓦片给 `＋想看`（`.tilewant`），复用全库检索行内 `.quickwant` 同一写入链路（`data-act="quickwant"`→`quickWant(id)`：`newEntry/markDeleted/saveMine/render` + toast + 8s 撤销，不新建存储 key），点击后 `saveMine` bump `mapRev`→`scheduleSig` 变→整表重绘，该瓦片下一帧即切「已收藏 + `＋1`」形态；③命中框桌面 **34×28**（高度 24→28，≥28 达成；触屏仍 44×44）；④`paintSchedule` 分帧重绘期间锁住 `min-height` + 复位滚动，修掉点 `＋1`/`＋想看` 后整页「跳回顶」的问题；⑤复查修掉 `.tp-glyph` 水平 padding 7→5px + `white-space:nowrap`：桌面 `.tileplus` 固定 34px 宽，原 `padding:0 7px` 只剩 18px 内容宽 < 全角「＋1」≈19px，导致「＋」/「1」折成两行（旧版 `opacity:0` 只在 hover 闪现、不常看得到，常显后暴露）；收到 5px 后内容宽 22px 单行容纳，按钮命中框仍 34×28 不变（`Range.getClientRects().length` 桌面 2→1）。硬约束实测（Playwright headless Edge，1440×900 / 320 / 暗色）：1440 一屏可见 8 行 / 行节距 79、页头（masthead 64 / header 65，320 时 header 120）、320 `scrollWidth==clientWidth==320`（无溢出）、`＋1`/`＋想看` 与标题/评分/话数 `getBoundingClientRect` 重叠=false（`.tilewant` 命中 52×28）、浅色文字 7.7:1（`--ink-2` on `--paper`）、暗色文字 7.26:1、未 hover `.tileplus` opacity=1（>0）、未收藏点 `＋想看` 后 `window.scrollY` 700→700（无跳，scrollDelta=0）、该瓦片 `beforeReady=false→afterReady=true` + `.tileplus` 出现 + `s=want` + toast「已加入想看…撤销」、点 `＋1` 回归 ep 3→4 计数 3/12→4/12；`check-csp` OK、`check-data` 0 问题、`test` PASS、`doctor` 45/3/0、`verify` **243/243**（241→243，新增 2 条真断言：`.tileplus` 未 hover `opacity>0`、未收藏 `.tilewant` 点击后变 `.ep-ready`）。截图 `frontend-opt/evidence/recheck3-20261222/finish-bg/`。

- [x] 2026-12-22 同步入口与面板措辞统一为「同步收藏」：上一轮只改了页头入口（按钮/aria 已「同步收藏」），但设置浮层分区标题仍叫「云同步（GitHub Gist）」、`#syncBtn` 仍写「云同步」，导致从「同步收藏」进来看到小标题叫「云同步」，歧义只解决一半。本轮把**所有面向用户**的「云同步」统一为「同步收藏」口径（分区标题、`#syncBtn` 文案、面板 `aria-label`、同步状态按钮 `title`、空态说明、三处 toast、断开确认、删除告警文案），代码标识（id/class/key/函数名）与同步逻辑一律不动；仅剩代码注释里的「云同步」为内部术语。硬约束实测：320 `scrollWidth==clientWidth`（无溢出）、面板标题「同步收藏（GitHub Gist）」在 320 宽 280 面板内单行不折行、页头入口 74×44（≥44）；`check-csp --write` 重算哈希、`check-data` 0 问题、`test` PASS、`doctor` 45/3/0、`verify` 241/241。截图 `frontend-opt/evidence/userpov-20261222/fix-sync-copy/`。

- [x] 2026-12-22 本季番组表瓦片「＋1」入口：周表瓦片原没有任何集数控件，用户想更新进度须切「我的番剧」逐行找（多跳两屏）。现对**已收藏**（`.ep-ready`）的番，在瓦片右下（cover 底角）给一枚轻量 `＋1` 药丸——桌面 `hover/focus-within` 才浮现（不做 240 个常显按钮），触屏常显且命中 ≥44×44（视觉约 30×22，热区撑大）；点击走 `changeEp(id,1)`，与行内 / 节目单共用同一 `entry.ep` 写入与 8000ms 撤销，不新建存储 key；瓦片计数 `3/12` 走 `.mark` flex 兄弟位（右钉、不被 meta 裁切、不与评分/话数/标题重叠），已追平 `disabled + aria-disabled` 灰态；roving 沿用 `.quickwant` 的 `syncQuickTabs`（整张番表只多 1 个 Tab 停靠点）。硬约束实测：1440 一屏 8 条 / 行节距 79、页头 65/120/120、320 无横向溢出、`＋1` 与评分/话数/标题 `getBoundingClientRect` 重叠=false、暗色 `＋1` 文字 15.25:1 / 边框 4.85:1（verify 239→241/241，新增 2 条真断言，截图 `frontend-opt/evidence/userpov-20261222/ep-schedule/`）。

- [x] 2026-12-22 页头全局搜索入口 + 云同步文案去歧义：页头工具行加一个搜索图标按钮（`#headerSearchBtn`，纯图标 `data-tool="search"`），点击 `setTab('all')` 并把光标送进检索框；`/` 与 `Ctrl/⌘+K` 从任意页也能打开；**不改 tab 信息架构、页头高度零增长**（1440=65px、390/320=120px 改前改后相同），本季七栏一屏 8 条 / 行节距 79 不变；「云同步」→ 可见文字「同步收藏」+ `aria-label`/`title` 明确「只同步收藏与进度、番表是镜像快照」，同步面板首句补解释（verify 239/239，截图 `frontend-opt/evidence/userpov-20261222/search-bg/`）。
- [x] 2026-12-22 数据快照徽标：全库检索结果条（`#resultbar`）在 `#resultLabel` 之后内联显示「快照 YYYY-MM-DD · Bangumi」，让列表不再被误当实时数据；本季番组表 / 我的番剧下 `hidden`（`render()` 内 `isAll` 门控），本季七栏一屏 8 条、行节距 79 零变化（verify 239/239，截图 `frontend-opt/evidence/userpov-20261222/badge-bg/`）。
- [x] 2026-12-22 暗色主题（跟随系统偏好）：`@media (prefers-color-scheme: dark)` 覆盖 `:root` 为印刷黑（hue≈54° 低饱和油墨），`<head>` 加暗色 `theme-color`，浅色渲染零变化；七栏线体系 / 封面发丝线 / 焦点环全部核对，暗色对比度扫描 `totalFails=0`、一屏 8 条与行节距 79 不变（verify 239/239，截图 `frontend-opt/evidence/userpov-20261222/dark-bg/`）。
- [x] 2026-12-22 R8 补测：行内「＋想看」chip 此前只被断言过 `.mark`（而 quickWant 行已不输出 `.mark`），对加入/取消/撤销/焦点/几何零覆盖。本轮补 4 条端到端断言（加入、取消+撤销恢复、不误触开详情、roving 只留 1 个 Tab 停靠点 + 前 20 行 chip 基线无锯齿），断言均可真红（verify 235→239/239，截图 `frontend-opt/evidence/ux-walkthrough-20261222/r8-bg/`）。
- [x] 2026-12-22 R6 收口：全库检索行内「＋想看」chip 绝对定位到行右上角，消除长标题行被 `margin-left:auto` 挤到第二行导致的锯齿行高；勾选态去掉 `.mark` 双表达（状态只由 chip 承担）。本季七栏 / 我的番剧零改动（verify 235/235，截图 `frontend-opt/evidence/audit-round3-20261221/r6/`）。
- [x] 2026-12-21 R5-B 收口：全库检索（`#grid`）行内快速「＋想看」三态 chip（未收藏「＋想看」/已收藏朱红勾选可取消，点击带 toast + 8000ms 撤销）；本季七栏番组表与「我的番剧」不受影响（verify 235/235，截图 `frontend-opt/evidence/audit-round3-20261221/r5b/`）。
- [x] 2026-12-21 R4-F 收口：栏头减重（顶边归零、只留底边 1px）、页脚左对齐 + 版本行尾 + `│` 分隔、toast 2000ms / 撤销 8000ms、无结果空态对齐 sibling（verify 235/235，截图 `frontend-opt/evidence/audit-round3-20261221/r4f/`）。
- [x] v1.6.79 设计升级 2：常显同步状态按钮 + 集数 +1 撤销/完结提示（verify 235/235）。
- [x] v1.6.78 设计升级 1：放送周刊编辑感（gap 14 / 移动工具条 / 栏头朱红刻线，APCA 0/953）。
- [x] v1.6.77 商业质感试点 Phase 3（视觉 P0–P2 + 体验 UX-01…32）：对比度、原生 select 重绘、命中区、hover 收进细指针媒体查询、硬编码色归零、筛选折叠、IME 组词守卫、分帧渲染。
- [x] 2026-12-21 现代克制改版（规范 `frontend-opt/specs/modern-ux-20261221.md` §3.5）。

## 2026-12-22 同步入口与面板措辞统一为「同步收藏」

- 动机：上一轮（见下节）只把页头入口改成「同步收藏」并补了 `aria-label`/`title`，但**同一功能的其他面向用户入口仍是旧措辞**——设置浮层分区标题 `云同步（GitHub Gist）`、执行按钮 `#syncBtn`「云同步」。用户从「同步收藏」点进来，看到的小标题却叫「云同步」，入口与面板自相矛盾，歧义只解决了一半。
- 改动（逐处，位置 / 旧 → 新，全部只动可见文案与 aria/title）：
  - `index.html:260` 分区标题 `云同步（GitHub Gist）` → `同步收藏（GitHub Gist）`；
  - `index.html:259` 面板 `aria-label="云同步设置"` → `"收藏同步设置"`；
  - `index.html:102` `#syncBtn`「云同步」→「同步收藏」（该按钮 `hidden`，仅作工具行 `data-tool="sync"` 的 click 目标，不占布局）；
  - `index.html:2215` 同步状态按钮 `title`「点击设置云同步」→「点击设置收藏同步」；
  - `index.html:248` 设置提示「不参与云同步」→「不参与收藏同步」；
  - `index.html:2561` 收藏空态「多来自云同步或旧备份…」→「多来自收藏同步或旧备份…」；
  - `index.html:4921/4924` toast「云同步完成…」→「收藏同步完成…」；
  - `index.html:4983` 断开确认「断开云同步？」→「断开收藏同步？」；`4996`「云同步未能断开」→「收藏同步未能断开」；`5005`「已断开云同步」→「已断开收藏同步」；
  - `index.html:592` 删除告警常量 `DEL_WARN_TEXT`「下次云同步时」→「下次收藏同步时」；`753`「下次云同步可能把这条拉回来」→「下次收藏同步…」。
- **未改**：所有 `syncBtn`/`syncState`/`GIST_KEY` 等 id、class、存储 key、函数名，以及 `buildPayload`/`gistPush`/合并逻辑一律不动；存储契约与同步行为零变化。
- 保留「云同步」的位置：**仅代码注释**（`index.html` 内 `//` 行如 `216 2171 2556 2603 4016 … 5400`、`styles.css` 的 `/* */` 注释）——它们是内部技术术语，不渲染给用户，保留不影响任何可见文案；技术说明语境里 Gist 段落原文已明确「同步的是你的收藏与观看进度」，读者不会误解。
- 硬约束实测（headless Edge，独立 profile）：设置浮层（`#syncModal`）分区标题「同步收藏（GitHub Gist）」；320 下 `documentElement.scrollWidth==clientWidth==320`（无横向溢出），面板宽 280（左右各留 20）、标题单行不折行、面板高度 521.375 与改前一致量级；页头「同步收藏」入口 `74×44`（命中高 ≥44）；字号沿用既有 `.sync-label`/`.sync-desc` 12–13px（≥12）。
- 门禁：`check-csp --write`（改内联脚本文案后重算 CSP 哈希，现 OK）；`check-data` 问题 0；`npm test` PASS；`doctor` 45 通过 / 3 警告（未提交 + 缺 tag + 领先远端，发布前预期）/ 0 错误；`verify` **241/241**（无断言涉及「云同步」产品文案，无需改 `verify.mjs`）。
- 硬约束：只改 `index.html` / `STATUS.md`；未改 `styles.css`（无可见文案）、未改 `data/`、未 push、未 stage 他人未提交的 `scripts/build-lite|build-pinyin|check-data|fetch-bangumi`、`scripts/lib/`、`.github/workflows/refresh-data.yml`。截图见 `frontend-opt/evidence/userpov-20261222/fix-sync-copy/`（`sync-modal-1440.png`、`sync-modal-320.png`、`header-sync-320.png`）。

## 2026-12-22 页头全局搜索入口 + 云同步文案去歧义

- 动机（搜索）：本仓此前**没有页头搜索**，搜索框只住在「全库检索」tab 的检索栏里——首屏（默认本季番组表）找不到搜索，与其余四仓「搜索首屏可达」不一致。**不动 tab 信息架构**（本季番组表 / 我的番剧 / 全库检索保持原样），只在页头补一个全局入口。
- 入口选型：选方案 a（纯图标按钮），因为它**最省高度**：塞进既有工具行（云同步 / 设置 / 更多那一行）里，桌面行高锁定 26px、与其它 `.tool` 同基线；窄屏工具行本就独占整行（≤640 换行成通栏 + 顶部细线），图标做成 44×44 方形药丸仍在同一行、不额外换行。markup：`<button class="tool tool-search" data-tool="search" aria-label="搜索番剧" title="搜索番剧（/ 或 Ctrl/⌘+K）">＋内联放大镜 `<svg>`</button>`，点击走工具行委托 `act==='search' → openHeaderSearch()`。
- 落点 `openHeaderSearch()`：`if (state.tab!=='all') setTab('all')` → 检索栏在 'all' 页可见，随后 `searchEl.focus()`（有历史词则 `select()` 整体选中便于覆盖），补一帧 `requestAnimationFrame` 兜底时序。
- 键盘：`/`、`Ctrl+K`（Mac `⌘+K`）在**任意页**都能打开并聚焦——此前 `/` 只在检索栏已可见（我是/全库页）时生效，本季页静默无反应；现在本季页按 `/` 自动切到全库并聚焦。`Esc`：有词清空并失焦、空值无历史也**直接失焦**（此前空值 Esc 不动作、键盘用户会被困在输入框）。帮助面板快捷键行同步改写。
- 云同步文案：可见文字 `云同步 → 同步收藏`（4 字，320 窄屏仍单行不溢出）；`aria-label="同步我的收藏（只同步你的收藏与观看进度，不影响番表数据）"`，`title` 同义并补「番表数据是随版本打包的镜像快照，不参与同步」。同步面板首句 `<p class="sync-desc">` 改为「这里只同步**你的收藏与观看进度**……番表数据（本季番组表 / 全库条目）是随版本打包的镜像快照，**不参与同步**」。**未改任何同步逻辑**。
- 页头高度零增长（实测 headless Edge，改前→改后）：1440 `65→65px`；390 `120→120px`；320 `120→120px`。关键点：工具行是 `align-items: baseline`——纯图标按钮无文字基线，用 baseline 对齐会当「底线」把窄屏整行抬高 7px；给 `.tool-search` 加 `align-self:center` 退出基线拉伸，页头高度回到改前值（这是第一版 127px 的根因，已修）。
- 硬约束实测：1440 本季七栏 `firstColVisibleRows=8`、`rowHeights=[79×8]`（一屏 8 条、行节距 79 与改前一致）；390/320 `scrollWidth==clientWidth`（无横向溢出）；搜索图标命中区 390/320 均 **50×44**（≥44），桌面视觉 24×24（`<svg>` 24px）、触屏 44×44；字号走既有 `.tool` 12/13px（≥12）；`:focus-visible` 由全局规则（`outline:2px solid var(--indigo)`）接管、可见。
- 交互断言（headless Edge / Playwright，独立 profile）：① 1440 点图标 → 已切「全库检索」（`.navitem[aria-pressed=true][data-tab=all]`）、`#searchbar.hidden=false`、`document.activeElement===#search`；② 该态 `Esc` → 焦点回到 `BODY`（失焦）；③ 从本季页(`season`)按 `/` → tab 变 `all` 且聚焦检索框；④ 本季页按 `Ctrl+K` 同效；⑤ 「同步收藏」按钮 `text/aria-label/title` 与面板解释句均如设计；⑥ 390/320 点图标能打开、`openOk=true`。控制台无新增报错（只剩 `file://` 下字体 CORS、CDN 数据 404 等既有环境噪音）。
- 门禁：`check-csp --write`（改内联脚本后重算哈希，现 OK）；`check-data` 问题 0；`npm test` PASS；`doctor` 45 通过 / 3 警告（未提交 + 缺 tag + 领先远端，发布前预期）/ 0 错误；`verify` **239/239**（未增删断言）。
- 硬约束：只改 `index.html` / `styles.css` / `STATUS.md`；未改 `data/`、未 push、未 stage 他人未提交的 `scripts/*`、`.github/workflows/refresh-data.yml`、`scripts/lib/`。截图见 `frontend-opt/evidence/userpov-20261222/search-bg/`（`01-{1440,390,320}-header-default`、`02-1440-header-search-open`、`04-1440-sync-panel`）。

## 2026-12-22 数据快照徽标（全库检索）

- 动机：本仓 2 万+ 条是**镜像快照**，来源与快照日期此前只在页脚（`#dataUpdated`），列表里看不到，用户会把冻结数据当实时数据。
- 位置：`.resultbar` 内、`#resultLabel`（包在 `#resultLive` `aria-live` 里）之后，**放在 `aria-live` 之外**——静态来源说明若落在 live region，每次重排都会被读屏重念一遍。markup：`快照 <time id="snapshotDate">…</time><span class="snapshot-age"></span><span class="snapshot-src"> · Bangumi</span>`，`title="镜像快照，非官网实时数据"`。
- 视图门控：`render()` 里 `snapshotBadge.hidden = !isAll`——只在「全库」tab 露出；本季番组表与「我的番剧」下 `hidden`（实测本季 `getComputedStyle(badge).display==='none'`、`hasAttribute('hidden')===true`），七栏表头绝不被挤。
- 日期同源：`renderDataUpdated()` 内复用已有 `ts`/`d`（与页脚 `#dataUpdated` 同一变量），不二次读 `META`；`<time>` 的 `datetime` 与文本都用 `YYYY-MM-DD`（页脚保留到分钟）。`META` 缺失时页脚与徽标同时显示「时间未知」。实测一致：徽标 `2026-12-17` / 页脚 `2026-12-17 17:44`。
- 超期弱提示：阈值 **120 天**（番表过季即显旧），超期加 `.is-stale`（`opacity:.8`）并在 `<time>` 后追加「（N 个月前）」，纯灰度、不用红/琥珀警报色。当前数据未超期 → 徽标干净无后缀。
- 颜色/字号：走 `--ink-2`（浅色 `#4e4b45`/纸底、暗色 `#a8a394`/黑底 7.26:1，均 ≥4.5）；字号实测 **13px**——被仓内既有分组选择器 `.resultbar span{font-size:13px}`(styles.css:1053) 接管，**与旁边结果文字同号、更贴合设计系统**且满足「字号 ≥12」，故未强行拉回 12px（拉回反而与同级文字错位）。字体 `var(--font-sans)`，不依赖背景图（全站 `background-image` 被清零）。
- 窄屏：`@media(max-width:380px)` 隐藏 `.snapshot-src`、`max-width:42vw` + ellipsis；320 实测 `scrollWidth==clientWidth`（无横向溢出）、`#resultbar` 溢出 0。
- 门禁：`check-csp --write`（改内联脚本后重算哈希，现 OK）；`check-data` 问题 0；`npm test` PASS；`doctor` 45 通过 / 3 警告（未提交 + 缺 tag + 领先远端，发布前预期）/ 0 错误；`verify` **239/239**（未增删断言，验收数不变）。
- 硬约束：只改 `index.html` / `styles.css` / `STATUS.md`；未改 `data/`、未 push、未 stage 他人未提交的 `scripts/*`、`.github/workflows/refresh-data.yml`、`scripts/lib/`。

## 2026-12-22 暗色主题（跟随系统偏好）

- 范围：本仓此前全文无 `prefers-color-scheme`，系统深色用户打开是整屏暖白。本轮新增 `@media (prefers-color-scheme: dark)` 覆盖 `:root`（排在文件末尾，同特异性靠源顺序压过两处浅色 `:root`），并在查询内设 `color-scheme: dark`；`<head>` 追加 `<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#16150f">`。**不加设置项、不做切换按钮**——完全跟随系统偏好，浅色渲染零变化（只新增暗色块，不动 `:root`(L19-72) 的 hex 权威）。
- 色相：`--paper #16150f` 取 hue≈54° 极低饱和「印刷黑 / 油墨」，与暖纸改版同一色相只在明度轴翻转，不做冷灰、不做纯黑。基础 token：`--ink #efeae0`(15.25:1)、`--ink-2 #a8a394`(7.26:1)、`--vermilion #e8806f`(6.75:1)、`--indigo #8aa6bc`(7.19:1)、`--rule #6b6656`(3.19:1 结构强线)、`--rule-soft #35322a`(1.43:1 装饰细线，与浅色同低对比策略)；`--ph-w*/--ph-s*` 占位色阶整体压成同一张油墨纸的明度微差；`--paper-grain: none`（纸纹 data URI stroke 写死 `%231a1a1a`，暗色会发亮成噪点，关掉后占位由 `--ph-fill` 实底承担，无空洞）。旧别名 `--bg/--panel/--line/--text/--muted/--accent/--pink/--purple/--gold/--grad/--st-*` 靠 `var()` 自动跟随，未重复写。
- 必要补丁 token（原视觉清单未列、实为必备）：① `--rule-mid` —— 七栏「列分隔线」实际用它（`styles.css:1280-1281` 覆盖了 `--rule-soft` 版），不补则停在浅色 `#a8a191`，暗底约 7:1 反比栏头强线(3.19)还亮，出现「列线比栏头亮」错层；取 `#4a4538`(1.92:1)，落在 rule(3.19) 与 rule-soft(1.43) 之间，保住「栏头强线 > 列/行分隔」三级体系。② `--rule-field`（表单/按钮/复选框边框与禁用文字，20+ 处）：浅色中性灰 `#8f8878` 在暖油墨底偏冷，换同色相暖灰 `#8a8372`(4.85:1)。③ `--vermilion-deep`（hover 文字 / `btn.primary:hover` 底）：`#7e1c16` 近黑红在暗底作 hover 文字几乎不可见、作按钮底时深底深字更糟；改 `#d1705f`（与暗底 5.39:1 可作 hover 文字，其上 `--paper` 深字亦 5.39:1 可作 hover 按钮底，双向达标）。
- 七栏线体系：栏头 `border`(--rule 3.19) / 列分隔(--rule-mid 1.92) / 行分隔(--rule-soft 1.43) 由 token 自动跟随，源顺序保证列线用 `--rule-mid` 版，未在暗色块重复声明；栏头保留 R6「单线 + 圆角轻块」。
- 封面发丝线：真实番宣图 `<img>` 在暗底易「炸白」，给 `.row .thumb img, .detail-cover img` 加 `outline: 1px solid var(--rule-soft); outline-offset: -1px`（outline 不入盒模型，缩略图框恒为 44×60 / 窄栏 32×43，行节距与一屏条数零影响；浅色不加此规则，零变化）。
- 焦点环 / selection 核对：`--indigo #8aa6bc` 暗底 7.19:1 可见，`:focus-visible` 无其他硬编码色；`::selection`（`color-mix(var(--vermilion) 20%, transparent)` 底 + `--ink` 字）暗色自动可读。未新增纸纹/颗粒、未改 `--mask-solid`（本仓无该项，`--scrim #1a1a1a` 作遮罩底色亦合法）。
- 对比度自检（暗色，脚本 `frontend-opt/evidence/userpov-20261222/dark-bg/shoot.mjs`，遍历可见文本节点取色 vs 合成背景，<3:1 记 fail）：season / search / detail / settings 四态 **均 `totalFails=0`**。
- 密度不回退：暗色桌面 1440×900 本季番组表第一列 `firstColVisibleRows=8`、`rowHeights={79}`（一屏 8 条、行节距 79 与浅色一致，outline 不改布局）；390 / 320 两模式 `scrollWidth==clientWidth`（无横向溢出）。
- 门禁：`check-csp` OK（未改内联脚本，哈希不变）；`check-data` 问题 0；`npm test` PASS；`doctor` 45 通过 / 3 警告（未提交 + 缺 tag + 领先远端，发布前预期）/ 0 错误；`verify` **239/239**。verify 断言调整（`iOS 主屏幕图标与全屏配置可用`，239 项不变）：原先断言 `themeColor.content==='#f4f1ea'` 且注释「不再跟随明暗」；改为**浅+暗双矩阵**——`querySelectorAll` 取全部 `theme-color`，断言存在浅色 `#f4f1ea`（无 media 或 media=light）且存在暗色 `#16150f`（media 含 `dark`），状态栏样式仍 `default`。用 `includes` 而非正则，避开 CDP `evaluate` 模板字符串里 `\s` 被吞的坑（首跑此项误报 238/239，修正后 239/239）。截图见 `frontend-opt/evidence/userpov-20261222/dark-bg/`（`season/season-mobile390/search/detail/settings` × light/dark）。
- 硬约束：未改 `data/`、未 push、未 stage 他人未提交的 `scripts/*`（`build-lite/build-pinyin/check-data/fetch-bangumi`）、`.github/workflows/refresh-data.yml`、`scripts/lib/`。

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

## 收尾轮 waiver 登记（2026-12-24）

- **N08 正文文本对比 1 处**（mobile-20261223，P1）：证据未给选择器，登记为已知项待下一轮探针定位；N08-NonText 已在本轮修（`#skipLink`/`#headerSearchBtn`/`.tool` border-top 提到 `--ink-2`）。
- **APCA 偏弱 365 处**（暗色，P2 信号级）：登记为已知项。

## 代码封板声明（2026-12-24 · B 方案）

- **代码改动冻结**：前端代码与逻辑不再改动；紧急修复须显式解封后修改并跑完整门禁。
- **数据刷新保留**：定时数据刷新继续运行（不 Archive，仍属活跃维护面）；自动提交仅限数据文件与 README/HANDOVER 等统计文案。
- **封板时点 CI**：五仓 CI 全绿（2026-12-24）。
