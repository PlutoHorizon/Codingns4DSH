# history.27

基于 history.26，合并额度修复 ad72be4 与 DSH More Agents v0.4.0-beta.1。使用 Node 24.9 以上及仓库指定的 pnpm 版本，执行 `pnpm install --frozen-lockfile`、`pnpm test`、`node --import ./tests/register-css-loader.mjs --test tests/recovery-h19.spec.mjs`、`npm pack`。本分支从本地 tarball 安装。

- 使用 DSH 0.3.0-rc.5 的运行时和类型。历史写入仅开放给 rc.1 至 rc.5。升级前应等待任务空闲，并备份 profile、会话、cli-sessions.json 和 history-import。
- 在 profile 里替换旧包 @jingyi0605/codingns4dsh，避免两个包同时加载。沿用上游设置迁移。已有 ~/.config/codingns4dsh 继续使用，新安装默认 ~/.config/dma。设置 DMA_STATE_DIR 时请指向现有状态目录，历史索引与绑定必须一起保留。
- 复用上游会话订阅和额度请求合并，保留桌面 CLI 探测、账号变更失效、临时故障的带时间缓存及 agy 拒绝退避。
- 保留 Claude Code、Codex、agy 的历史导入、续聊、增量同步、独立写锁、压缩新建、目标协调和中断压缩保护。删除时默认不清理外部原生历史。
- macOS 隔离验收可设置 CODINGNS_VERIFY_APP 指向应用 Contents，CODINGNS_HISTORY_PACKAGE 指向构建的 tarball，执行 node scripts/verify-history-auto-import.mjs。测试使用临时 CLI 和工作区。
