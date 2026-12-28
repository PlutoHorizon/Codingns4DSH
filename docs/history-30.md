# history.30

基于 [history.29](history-29.md) 合并 [上游 0.4.0-beta.2](https://github.com/jingyi0605/Codingns4DSH/releases/tag/v0.4.0-beta.2)，配套 DSH 0.4.0-rc.1。升级前备份会话、工作区、插件配置和同步索引。旧宿主可能无法读取新版工作区数据。

## Codex 多目录导入

在外部 Agent 设置中扫描历史，展开会话查看所有目录。导入前确认目录清单。原运行目录在项目根目录中时优先使用它，否则按 Codex 的目录顺序选择首项。缺少可信顺序且无法确定主目录时停止导入。多目录项目最多支持 32 项，需要使用可访问且不重复的实际绝对路径。

首次导入复核目录清单。新工作区通过 DSH 的环境接口配置目录，已有同主目录的工作区须与多目录清单相符，不自动增加授权。已绑定会话保持原映射。工作区目录清单本身不改变外部 CLI 的沙盒策略。

## 搜索

导入面板保留标题、预览、路径和 ID 筛选。输入停顿 300 毫秒后，对已绑定会话调用官方全文搜索，合并最多 50 个命中。只返回会话 ID，不建立第二套正文索引。DSH 索引覆盖原生消息，包括导入后的续聊。导入的插件历史事件和未导入的外部日志不在该索引内。索引不可用时仍可使用本地筛选。

## 验证

执行 `pnpm install --frozen-lockfile`、`pnpm run i18n:check`、`pnpm test` 和 `npm pack --ignore-scripts`。在 macOS 上用 `scripts/verify-history-auto-import.mjs` 验证桌面宿主。常规模式覆盖目录迁移与多目录绑定，设置 `CODINGNS_VERIFY_HANDOFF=1` 可验证压缩后新建会话。两种模式使用隔离的测试数据和模拟 CLI。
