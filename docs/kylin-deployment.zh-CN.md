# 麒麟服务器部署端口

在麒麟服务器上运行 RECAST 的 VS Code 扩展宿主。按部署方提供的远程桌面或 SSH 入口进入服务器后，在服务器上打开工作台。

| 服务 | 服务器监听地址 | 接口 |
|---|---|---|
| SeekDB | `127.0.0.1:30001` | SQL。容器内部仍使用 `2881`。 |
| 向量编码 | `127.0.0.1:30002` | `/v1/embeddings` |
| 候选重排 | `127.0.0.1:30003` | `/v1/rerank` |
| 语义查询 | `127.0.0.1:30004` | 工作台调用的索引查询接口 |
| 适配后端 | `127.0.0.1:30005` | 工作台调用的生成接口 |

这些端口由服务器上的扩展宿主使用，均绑定回环地址。通过服务器提供的远程入口使用工作台。SeekDB 管理端口沿用 Compose 的本机映射 `127.0.0.1:2886`，仅用于本机管理。

## 启动

在仓库根目录运行以下命令。请在同一终端启动扩展，确保它继承端口配置。

```bash
source scripts/kylin-ports.sh
npm run workspace:check
npm run dev:extension
```

配置启用固定端口后，同一台服务器只启动一个 RECAST 扩展宿主窗口。启动完成后查看终端的 `RECAST services ready` 及端口输出，也可在服务器上运行 `ss -ltn` 检查监听地址。默认使用独立的 `recast-kylin` Compose 项目和 `recast-kylin-seekdb` 容器。若同名容器已经使用旧端口，核对端口映射并保留数据卷。

服务器无法访问外网时，提前准备与麒麟系统架构匹配的 Node.js、VS Code、Codex CLI 和 Docker，以及 npm 依赖、SeekDB 镜像、Java 扩展 VSIX、推理运行时和两份检索模型缓存。推理运行时预置后可设置 `FOREXPLORE_EMBEDDING_SKIP_INSTALL=1`。代码生成还需要服务器能访问支持 Responses API 的模型服务。首次切换到固定端口后，在工作台「设置 → AI 服务」中保存模型地址和密钥。
