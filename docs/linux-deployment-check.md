# Linux 部署与复验

在扩展宿主所在的 Linux 系统中安装 Git、Node.js 24、npm 和所用版本的 Codex CLI。目标代码、参考仓、Codex 会话与语言工具链位于这台宿主机上。SeekDB、embedding 和 reranker 可以分别配置地址。每次并行验证同一份代码时为各任务分配独立的项目副本，运行器会在项目下生成报告。

## 首次安装

从冻结包执行 `git clone <bundle> recast`，进入目录并运行 `npm run workspace:check`。首次安装时依赖检查可能提示先执行 `npm ci`，安装后再次检查。接着执行 `npm run build` 和 `npm run skills:check`。Windows 和 WSL 双工作区需要按根目录 AGENTS.md 配对，同步源码，分别安装依赖。Linux 服务账户需要能读写自己的 home、临时目录和项目工作区。

- **SeekDB**。本地使用 Docker Engine 和 Compose。先用同一服务账户执行 `docker info`。默认的 `npm run services:up` 会复用现有容器，首次启动时由 Compose 建立容器和持久卷。已有数据库须保留原卷。独立实例应各自设置 `COMPOSE_PROJECT_NAME`、`SEEKDB_CONTAINER`、`SEEKDB_PORT` 和 `SEEKDB_ADMIN_PORT`。代理或远端数据库配置 `CODE_INTELLIGENCE_SEEKDB_HOST`、`_PORT`、`_USER`、`_PASSWORD` 和 `_DATABASE`（后四项使用相同的完整前缀）。首次建库或导入还需要相应的写入权限。
- **模型服务**。默认在回环地址的 4021、4022 端口监听。首次启动需要可下载模型的网络和用户持久缓存。也可预置 `FOREXPLORE_EMBEDDING_TOOLS` 和 `FOREXPLORE_MODEL_CACHE`。跨机部署可在宿主建立私有 SSH 隧道，分别设置 `CODE_INTELLIGENCE_EMBEDDING_URL`（含 `/v1/embeddings`）和 `CODE_INTELLIGENCE_RERANK_URL`（含 `/v1/rerank`），以及各自的 `CODE_INTELLIGENCE_EMBEDDING_MODEL`、`CODE_INTELLIGENCE_RERANK_MODEL`。向量维度默认 384，应与数据库索引一致。如果外部提供方没有返回设备和精度的 `/health`，还要显式配置与建索引一致的 `CODE_INTELLIGENCE_EMBEDDING_VARIANT`。本地模式使用后台进程，部署方负责用服务管理器维持进程、隧道和开机启动。
- **Codex CLI**。在同一个 Linux 账户下检查 `codex --version` 和 `codex app-server --help`，配置实际使用的提供方、模型、认证和可达地址。验收模型调用时，用临时公开样例执行一次实际翻译并检查产物。凭据单独注入。
- **语言环境**。Python 选择项目虚拟环境，在其中安装项目依赖、pytest、pytest-cov 和 coverage。可用工作台的“配置验证环境”选择解释器。Java 需要目标 JDK、Maven 或项目 Gradle wrapper；JavaScript/TypeScript 需要项目锁文件所对应的依赖及 Jest 或带同版本 coverage-v8 的 Vitest。C/C++ 使用 CMake、CTest、GCC/G++ 与匹配版本的 gcov；C# 需要项目声明的 SDK、运行时、测试适配器及 Coverlet。请让扩展宿主进程实际继承 PATH、JAVA_HOME、DOTNET_ROOT 等配置。

## 部署后验收

如果向量端点需要 Bearer 认证，在工作台进程配置 `CODE_INTELLIGENCE_EMBEDDING_API_KEY`。如果模型固定输出维度而不接受请求中的 `dimensions` 字段，设置 `CODE_INTELLIGENCE_EMBEDDING_SUPPORTS_DIMENSIONS=false`。对于需要自行鉴权的重排服务，可使用私有隧道或在内网反向代理上完成鉴权。

在扩展宿主上运行 `npm run services:up`。应能完成 SQL 查询，外部模型端点应对实际输入返回预期维度的向量或有效评分。然后执行以下命令。

```bash
npm test
npm run test:scripts
npm run test:verifier
npm run test:verifier:e2e
npm run typecheck --workspace forexplore-vscode
```

需要验证全部语言时，按 services/translation-verifier/README.md 的 *real-runner regression suite* 段准备独立的运行器目录（包含 .NET 10 测试样例的依赖）。使用如下命令核对实际工具链、报告和可重放的回归。

```bash
RECAST_NATIVE_E2E=1 RECAST_RETAINED_TESTS_E2E=1 \
TRANSLATION_VERIFIER_RUNNER_E2E=1 TRANSLATION_VERIFIER_RUNNER_DEPS=/path/to/deps \
  npm run test:verifier:e2e
```
