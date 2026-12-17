# history.16 合并与验证记录

插件版本为 `0.3.0-rc.2-history.16`。两个父版本分别是 [history.15](https://github.com/PlutoHorizon/Codingns4DSH/commit/9c0e42427c02769e4ee4b8c3c6da1cb02754f19b) 和 [上游 rc.2](https://github.com/jingyi0605/Codingns4DSH/releases/tag/v0.3.0-rc.2)。[上一版记录](history-15.md) 中的版本限制只适用于当时的构建。

## 合并取舍

- 使用上游的 Cordis 分支去重实现和回归测试。Codex 会话探测复用上游支持压缩文件、取消信号的首行读取器，保留分段文件名匹配。历史导入仍按引用链、字节边界和账号归属逐段核验。
- 工作区目录选择优先使用上游的 snapshot、Factory 查询和延迟挂载。在只公开注册接口的兼容宿主中保留注册与回滚逻辑。会话切换沿用上游流程，导入后刷新选择状态。
- 保留上游的订阅展示、账号信息和耗尽窗口刷新策略，叠加 Codex、Antigravity 临时失败缓存和过期标识。保留 AGY Auto 及子代理权限隔离。
- 保留 Claude Code 和 Codex 的工作区筛选、自动创建、原生续接、手动增量同步、去重恢复、历史 Markdown 和工具折叠。保留 macOS 和 Windows CLI 检测、Windows 扩展盘符路径、旧父会话校验、分段容量限制及[界面分页](history-pagination.md)。不需要重新导入已绑定会话。
- DSH 历史写入仅允许 0.3.0-rc.1、rc.2、rc.3。其他版本仍需核对宿主内部接口。插件版本和宿主版本独立。

## 本地构建

在本分支使用 Node.js 24.9 或更高版本与 pnpm。生成的 tgz 可供本地安装。先备份目标 profile 与历史索引，避免多端同时写同一个原生会话。

```sh
pnpm install --frozen-lockfile
pnpm run build
npm pack --ignore-scripts
```

## 验证范围

- macOS 全套测试共 4412 项，4362 项通过，50 项因平台、宿主资源等条件跳过。Windows 专项仍需实机复测。
- DSH rc.2 桌面宿主使用独立 profile 和模拟 CLI 验证打包版的导入、绑定、续接、增量同步和分支次数。未调用真实模型。
- DSH rc.3 对照了官方 agent-loop 和 session-store，验证原生维护方法片段配合 rc.3 会话库的失败恢复和重复写入。尚未在完整 rc.3 桌面应用中验证。
- Linux 临时环境中的真实长会话验证使用内存 DSH 会话，不写入生产历史。界面分页单独使用模拟事件验证，不能据此推断真实界面内存峰值。
