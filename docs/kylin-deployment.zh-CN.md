# 麒麟服务器部署端口

在本机 VS Code 使用 Remote-SSH 连接麒麟服务器。RECAST 扩展、目标工程、数据库、模型服务及验证工具都在服务器上运行。

| 服务 | 服务器监听地址 | 接口 |
|---|---|---|
| SeekDB | `127.0.0.1:30001` | SQL。容器内部仍使用 `2881`。 |
| 向量编码 | `127.0.0.1:30002` | `/v1/embeddings` |
| 候选重排 | `127.0.0.1:30003` | `/v1/rerank` |
| 语义查询 | `127.0.0.1:30004` | 工作台调用的索引查询接口 |
| 适配后端 | `127.0.0.1:30005` | 工作台调用的生成接口 |

这些端口由服务器上的扩展宿主使用，均绑定回环地址。通过服务器提供的远程入口使用工作台。SeekDB 管理端口沿用 Compose 的本机映射 `127.0.0.1:2886`，仅用于本机管理。

## 启动远程工作台

1. 在服务器上用准备好的离线安装脚本启动依赖并写入远程扩展配置。若已手动安装依赖，可以从仓库根目录执行下列命令。按本机安装位置设置 Codex 的绝对路径。

   ```bash
   source scripts/kylin-ports.sh
   export ADAPTATION_CODEX_COMMAND=/absolute/path/to/runtime/bin/codex
   npm run services:up
   node scripts/write-kylin-runtime-config.mjs
   ```

   如果 SSH 在服务器上直接监听 `30005`，就在运行 `source` 之前执行 `export RECAST_ADAPTATION_FIXED_PORT=8788`，让适配后端在服务器本机使用 `8788`。

2. 在本机安装 Remote-SSH，把本机 VS Code 用户设置 `remote.SSH.localServerDownload` 设为 `always`，并使用管理员提供的 SSH 地址、端口和账号连接。这样 VS Code Server 可由本机下载并通过 SSH 传到服务器。
3. 打开远程窗口后执行「Extensions: Install from VSIX」，安装离线包中的 Linux RECAST VSIX 到 SSH 主机。远程 VS Code 账号须与第 1 步相同。扩展启动时会从 `~/.config/recast/kylin-runtime.json` 读取端口、模型标识及工具路径。重新生成该配置后，用「Developer: Reload Window」加载新值。
4. 从远程窗口打开服务器上的目标工程，然后执行「RECAST: 打开智能开发工作台」。在「设置 → AI 服务」填写服务器可访问且兼容 Responses API 的模型地址和密钥。

启用固定端口后，同一台服务器只打开一个 RECAST 扩展宿主窗口。检查服务器上的 `ss -ltn` 和 VS Code 内的 RECAST 输出。默认使用独立的 `recast-kylin` Compose 项目和 `recast-kylin-seekdb` 容器。若同名容器已使用旧端口，核对端口映射并保留数据库数据卷。
