# data/ 数据目录说明

本目录是**番剧季表数据快照**（`anime-data.js`、`anime-lite.js` 等），由云端定时任务自动刷新
（见 `.github/workflows/refresh-data.yml`），抓取/构建脚本在 `scripts/`（`fetch-*` / `build-*`）。

## 维护约定（降低后期维护压力）
- ⚠️ **不要手工编辑本目录**：会被下次刷新覆盖，且可能破坏数据一致性。
- 数据异常 → 查 `scripts/` 对应 pipeline 或 workflow 运行日志，**不要改 data/**。
- 发版走 `npm run bump`（见 `.pwabump.json`，已排除 data/），与 data/ 无关。
- 数据管道属低频维护（云端已自动），平时不碰。