# Linux 服务端与 Windows 插件

服务器保存历史仓、索引和模型配置。插件上传项目和需求，可以关闭后重新打开查看任务。生成结果下载到单独的目录。

提交项目只需需求和骨架。Translator 实现并编译代码，Verifier 根据需求编写测试。验出缺陷后，Translator 可以在返修会话里重跑对应的用例。

## Linux

1. 在已有 RECAST Linux 环境中解压服务端包。准备 Node.js 24、Git、Codex CLI、SeekDB 和所用项目的编译、测试工具。已有麒麟部署的运行配置会由任务进程自动读取。若 Node.js 来自麒麟离线包，先将该包的 `runtime/bin` 加入当前账号的 `PATH`。其它环境可以沿用本地工作台的 `CODE_INTELLIGENCE_*` 环境变量，默认 SeekDB 为 `127.0.0.1:2881` 的 `recast` 库。
2. 进入解压后的 `recast-server` 目录，执行 `./recast configure`。按提示输入模型 API 地址、模型名、API Key、监听端口和服务器上的历史仓路径。模型地址沿用当前整仓流水线，需能处理 Chat Completions 和 Responses。API Key 保存在服务账号的私有配置文件中。
3. 执行 `./recast user alice`，把生成的连接令牌给 Alice。给其他同事分别执行一次。这是插件连服务器用的令牌。模型 Key 只需在服务器上配置一次。
4. 执行 `./recast serve`，终端会显示可访问的地址和任务进度。要在退出 SSH 后继续运行，使用 `nohup ./recast serve >recast-server.log 2>&1 </dev/null &`。默认对外端口为 30004，历史仓在服务启动时增量索引，此时插件已可连接并提交任务。跨不受信任的网络使用 HTTPS 反向代理或 SSH 隧道连接服务。
5. 默认配置和任务在 `~/.config/recast-server`，可通过 `RECAST_SERVER_HOME` 修改。运行时可以用 `RECAST_MODEL_API_KEY` 提供模型凭据。已有的宿主编译或公开测试命令可通过 `ADAPTATION_WORKSPACE_COMPILE_COMMAND`、`ADAPTATION_WORKSPACE_VERIFICATION` 指定。

## Windows

1. 在本地 VS Code 命令面板选择 **Extensions: Install from VSIX**，安装 `recast-client.vsix`。
2. 执行 **RECAST: 连接项目服务器**，输入上一步的服务器地址和个人连接令牌。采用 WSL 默认端口转发时，在同一台 Windows 上可填 `http://localhost:30004`。
3. 执行 **RECAST: 提交项目到服务器**，选择磁盘上的项目目录，输入需求或选一个需求文件。
4. 在 **RECAST: 查看远程任务** 中选择任务，可以看进度、取消执行、打开验收报告或下载结果。插件重连后可以看到此用户之前的任务。服务器进程重启时，正在执行的任务会标记为中断。

## 从源码构建

Windows 在仓库根目录运行 `npm run workspace:check` 后执行 `npm run package:client --workspace forexplore-vscode`，安装包位于 `apps/vscode-extension/dist/recast-client.vsix`。Linux 在自己的检出目录执行 `bash scripts/package-project-server.sh`，服务端包位于 `output/`。
