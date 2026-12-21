# STATUS

- 状态：已完成
- 一句话说明：本地优先的番剧浏览与追番清单，内置 Bangumi 1990–2026 季度数据；暖纸电视报风格，本季番组表为七栏放送表。
- 在线地址：<https://xyykmkefke.github.io/bangumi-anime-library/>
- 当前版本：v1.6.79

## 当前进度

- [x] v1.6.79 设计升级 2：常显同步状态按钮 + 集数 +1 撤销/完结提示（verify 235/235）。
- [x] v1.6.78 设计升级 1：放送周刊编辑感（gap 14 / 移动工具条 / 栏头朱红刻线，APCA 0/953）。
- [x] v1.6.77 商业质感试点 Phase 3（视觉 P0–P2 + 体验 UX-01…32）：对比度、原生 select 重绘、命中区、hover 收进细指针媒体查询、硬编码色归零、筛选折叠、IME 组词守卫、分帧渲染。
- [x] 2026-12-21 现代克制改版（规范 `frontend-opt/specs/modern-ux-20261221.md` §3.5）。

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
