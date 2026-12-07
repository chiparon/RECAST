# RECAST 麒麟离线安装

适用于麒麟高级服务器 V10 x86_64。服务器应已有可用的 SSH 登录服务。RECAST、数据库、检索模型和 Python 验证工具在服务器上运行，界面由本机 VS Code Remote-SSH 提供。

## 在服务器上安装

1. 上传离线包，用之后连接 Remote-SSH 的同一个 Linux 账号解压。应保留解压目录作为安装目录。

   ```bash
   tar -xzf RECAST-Kylin-V10-x86_64-offline.tar.gz
   cd RECAST-Kylin-V10-x86_64-offline
   ```

2. 如果服务器没有 Docker，管理员在此目录执行下面的命令。安装后请管理员为 Remote-SSH 账号配置 Docker 访问权限，并重新 SSH 登录，确认 `docker info` 能成功。

   ```bash
   sudo bash ./install-docker.sh
   ```

   需要由此脚本授权时，管理员可执行 `sudo bash ./install-docker.sh --grant-docker-access 用户名`。Docker socket 权限等同于主机 root 权限，按服务器管理规则授予。

3. 用 Remote-SSH 账号安装运行时并启动本地依赖。

   ```bash
   ./install.sh
   ./start.sh
   ```

   `start.sh` 会从包内导入 SeekDB 镜像并启动检索服务，服务可用后将连接配置写入 `~/.config/recast/kylin-runtime.json`。服务器重启后再执行一次 `./start.sh`。如果已在服务器上通过其他方式装好匹配的 VS Code Server，可以用 `./install.sh --runtime-only`。

   RECAST 的端口依次为 SeekDB `30001`、向量编码 `30002`、候选重排 `30003`、语义查询 `30004`、适配后端 `30005`。它们都使用服务器的回环地址。假如服务器上的 SSH 直接占用了 `30005`，改用下列命令启动，扩展会读取实际保存的端口配置。

   ```bash
   RECAST_ADAPTATION_FIXED_PORT=8788 ./start.sh
   ```

## 从本机使用

1. 本机 VS Code 安装 Microsoft Remote-SSH，用管理员提供的 SSH 地址、端口和同一个账号连接。包内 VS Code Server 匹配 **VS Code 1.149.0 Stable** 的版本提交号 `fd90a6deb021003d28f232fd2199a70348aa3d28`。可在本机「帮助 → 关于」核对提交号。如果本机使用其他版本且能联网，将本机设置 `remote.SSH.localServerDownload` 设为 `always`，由 Remote-SSH 下载匹配版本并上传。
2. 在远程窗口运行「Extensions: Install from VSIX…」，选中离线包中的 `recast-linux-x64.vsix`。若选择器打开的是本地文件，先在本机解压该文件再选择。扩展列表中应显示 RECAST 安装在 SSH 主机上。
3. 在远程窗口打开服务器上的项目，运行「RECAST: 打开智能开发工作台」。进入「设置 → AI 服务」，选「其它」，填 API Base URL、模型和密钥。URL 填接口根路径，完整流水线需要该服务同时提供 `/responses` 与 `/chat/completions`。服务器本机的地址可用 HTTP，其他地址使用 HTTPS。自行确认服务器能访问所填接口。

本包提供 Python 和 pytest 作为验证工具。项目自身依赖及 Java、Go 等语言的编译或测试环境按目标项目准备。Node 和 VS Code Server 要求 glibc 2.28 或以上，VS Code Server 同时需要 libstdc++ 提供 `GLIBCXX_3.4.25`。启动失败时先看包内 `logs/`、`docker info` 和远程窗口的 RECAST 输出。
