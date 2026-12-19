# AGENTS.md

## 技术形态

- 单文件前端：`index.html`（结构 + 内联 `<script>` + 内联 `<style>` 少量）+ `styles.css`。
- `index.html` 通过 `<meta http-equiv="Content-Security-Policy">` 启用 CSP，内联脚本以 sha256 哈希白名单放行（`script-src` 中的 `'sha256-...'`）。改内联脚本会改变哈希，需重算。
- 数据从 CDN 加载：`data/anime-data.js`（含 `window.ANIME_DATA` / `window.ANIME_META`），线上按 `cdn.jsdelivr.net` → `gcore.jsdelivr.net` → 同源 `data/anime-data.js` 竞速回退；本地 `localhost/127.0.0.1` 直接走同源。
- `sw.js` 为 Service Worker（离线缓存 + 域名守卫），`manifest.webmanifest` 为 PWA 配置。
- `.pwa-kit` 为共享 submodule（CSP 门禁 / bump 的统一来源），克隆需 `--recursive`。

## 门禁

- `npm run check-csp`：内联脚本 sha256 哈希与 CSP 白名单一致。
- `npm run check-data`：数据质量校验（题材/放送星期覆盖、条目总数、lite 与全库一致性）。
- `npm test`：SW 缓存域名守卫（jsDelivr 精确/子域匹配，禁止 `indexOf` 模糊判断）。
- `npm run verify`：端到端浏览器验收（当前 233 项），需本机 Edge/Chrome。
- CI 另跑 `doctor / audit --check / views / invariants / multi-tab / check-loading`。

## 坑

- 改内联脚本后必须重算 CSP：`npm run check-csp -- --write`，否则门禁失败。
- README 数据条目数由 `scripts/sync-readme-stats.mjs` 自动对齐当前数据口径，勿手改「数据文件：`data/anime-data.js`（约 … 部，YYYY–YYYY）」行（历史 changelog 旧数字不动）。
- `check-invariants` 存在已知的 querySelector 选择器偏差待修（断言选择器与实际 DOM 不完全一致，可能误报），改动该脚本前先核对 `index.html` 真实节点。
- submodule 初始化：`git submodule update --init --recursive`（CI 已配 `submodules: recursive`）。
## 前端设计硬底线（2026-12-19 落地）

工作区守则：`../../frontend-opt/design-rules-and-references.md`。改动用户可见界面时至少守住：

- **字号**：正文默认档 ≥14px、任何可见文字 ≥12px、移动端表单输入 ≥16px（防 iOS Safari 聚焦自动缩放）。
- **命中区**：桌面 ≥24×24 CSS px、触屏 ≥44×44、相邻 ≥8px；视觉元素可以小，用 padding 撑命中区。
- **对比度**：正文 ≥4.5:1、大字与非文本部件（含焦点指示器）≥3:1；状态不能只靠颜色。
- **响应式**：320 CSS px 宽度无横向滚动；键盘全流程可达，焦点可见且不被吸顶/浮层遮挡。
- **裁决顺序**：可访问性与可读性硬底线 > 既有题材身份 > 新增装饰。不达标又必须保留的，按守则 §4 在本仓 `STATUS.md` / 交接文档登记豁免（写清哪条、为什么、影响面、复查时间）。

机检（工作区根执行，四视口 1280/1024/390/320，产出 `audit.json` 与截图）：
`node frontend-opt/tools/audit-rules.mjs .repos/<本仓> "" frontend-opt/evidence/rules-audit-<日期>`
