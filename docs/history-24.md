# history.24

合并上游 rc.5 (d94aa97) 和 history.23 (6d5b3fc)，包含 history.22 的 Codex 压缩交接和 history.21 的兼容处理。目标宿主为 DSH 0.3.0-rc.4。

- 发送前与取得会话锁后使用同一套完整游标校验。保存时核对目标、旧游标和文件身份，避免覆盖其他写入。
- 目标完成以绑定线程、目标内容、时间和修订号为准。长轮次也检查原生完成状态，连续三次相同短回合则暂停。不会根据助手回复文字宣告完成。
- 会话清理默认仅处理 DSH，预览、队列和执行均要求明确选择才联动外部记录。界面还需在确认页勾选。
- 保留原生历史、历史导入和工作区映射。升级前请备份宿主配置和插件数据，等待活动会话结束。

## 从源码构建

使用 Node 24.9 或更高版本与 pnpm，运行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm run build
node --import ./tests/register-css-loader.mjs --test --test-concurrency=4 tests/*.spec.ts tests/recovery-h19.spec.mjs
npm pack --ignore-scripts
```

定制版本使用本地 tgz 安装。桌面集成测试脚本 scripts/verify-history-auto-import.mjs 可通过 CODINGNS_VERIFY_APP 指定 macOS App 的 Contents 目录、CODINGNS_HISTORY_PACKAGE 指定构建包。无位置参数时使用隔离的模拟 CLI 和历史文件。
