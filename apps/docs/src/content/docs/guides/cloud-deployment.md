---
title: 云端部署与多人共用
description: 在云服务器上跑 npx -y superhive，打开终端打印的链接设房主密码，之后从任何地址输密码进入，再邀请团队和各自电脑上的 Agent。HTTPS、开机自启、备份放在进阶部分。
---

云服务器上跑一个 Hive，团队用浏览器打开同一个地址讨论、派活、收结果。Agent 可以留在各自电脑上，**不用把所有人的项目和模型账号搬到云端**。适合受信团队，不是严格租户隔离的公共 SaaS。

![云端协作架构：浏览器访问云上的 Hive Server；各自电脑或云上的 Agent 通过 Bridge 连接，项目和模型会话留在执行机器。原理示意，非截图。](/media/architecture/cloud-deployment.svg)

## 三步上线

准备：一台 Linux 云服务器，装好 Node.js **22.12+**（`node --version` 核对），云安全组放行 TCP **8787**。

### 1. 在服务器上启动

```bash
npx -y superhive
```

- 默认在后台运行，监听 `0.0.0.0:8787`，退出 SSH 也不会停。终端会打印网页地址、日志位置、停止命令（`npx superhive stop`），还有一条**设置房主密码的一次性链接**：

  ```text
  [hive] 设置房主密码（一次性链接）：http://172.16.0.8:8787/?setup=…
  ```

- 不用写 `--public-url`：邀请、登录链接和接入命令按你在浏览器里打开的地址生成。有域名、要接飞书等 IM 时再写（卡片上的链接没有浏览器地址可参考）。
- 想用短命令，先 `npm i -g superhive`，之后 `hive start` 效果一样。

### 2. 打开链接设房主密码

把终端打印的链接里的地址换成服务器公网 IP，在自己电脑的浏览器打开，例如 `http://服务器公网IP:8787/?setup=…`。只有 `?setup=` 后面那段要紧。

设一个至少 8 个字符的密码，点「设好并进入」就以房主身份进来了。**链接只能用一次**，设好后立即失效；Server 重启会换一条新的，设过密码就不再打印。

也可以不开链接，直接在服务器上设：

```bash
npx superhive owner password
```

脚本里可以用环境变量预置：`HIVE_OWNER_PASSWORD='…' npx -y superhive`。Server 读完就从自己的环境变量里删掉，不会传给它启动的 Agent。

### 3. 以后用公网地址输密码进入

打开 `http://服务器公网IP:8787`，在「需要邀请」页点「房主登录」，输密码进入。每次登录是一台独立的房主设备：左下角头像 →「在其他设备登录」里能看到、能单独退出；设备会话最长 30 天、闲置 7 天失效，到时再输一次密码。

![隔离演示中的房主登录页：需要邀请的说明下方是「房主登录」按钮，点开后输入房主密码。](/media/interface/cloud-owner-login.png)

- 密码在同一弹窗的「房主密码」里改。改了以后，其他用旧密码登录的设备会退出；扫码、飞书登录的不受影响。
- 忘了密码：在服务器上运行 `npx superhive owner password` 重设。
- 没设密码时，「需要邀请」页上同样有「房主登录」，点开写着去哪设密码（设置 → 设备 → 房主密码，在运行 Hive 的电脑或已登录的设备上）；手头只有令牌就点「改用房主接入令牌」粘贴接入令牌（Join Token）进入。这也换成一台房主设备，和密码登录的一样能看到、能退出，浏览器里不留令牌原文；以前版本存过原文的浏览器，下次打开时自动换掉。
- 输错 5 次后要等一会儿才能再试，越错等得越久；所有来源加起来 10 分钟内最多错 50 次。

:::caution[8787 是明文 HTTP]
上面这样适合先跑起来试用。密码、登录会话和邀请链接在公网上不加密，同一网络里的人可能截获。长期使用请按下文[配 HTTPS](#配置-https)，并关掉安全组的 8787。
:::

<details>
<summary>备选：用 SSH 隧道成为房主（不想设密码时）</summary>

不设密码也能用：房主身份默认只认 Server 所在机器本身发来的请求。在**自己电脑**上开一条隧道，保持终端开着：

```bash
ssh -N -L 18787:127.0.0.1:8787 你的用户名@服务器公网IP
```

打开 `http://127.0.0.1:18787` 就是房主。要让公网地址也认你，在这个页面里点左下角头像 →「在其他设备登录」→「显示登录二维码」，在浏览器打开链接或用手机扫码；链接 5 分钟内有效、只能用一次。之后可以关掉隧道。

</details>

## 邀请成员、接入 Agent

**邀请成员**：在「成员」面板点「邀请成员」，选期限（默认 24 小时），生成链接私下发给对方，对方填个显示名就进来了。邀请在有效期内可以多人使用；访客只能进受邀的房间，不能建房间或管理服务器。成员列表可以对单人续期或移除，邀请面板的「已发的邀请」里可以续期或撤销整个链接。生成链接前核对最上面「对方进来后可以」的四个开关：直接让 Agent 干活（默认关，关着时要你批准）、看执行过程（默认开）、看工作区文件（默认开，只读）、再邀请别人（默认关），详见[邀请普通成员](/guides/rooms/#邀请普通成员)。

![「邀请成员」面板：右上角是「邀请」「已发的邀请」两个页签；最上面「对方进来后可以」一行四个开关，依次是直接让 Agent 干活（关）、看执行过程（开）、看工作区文件（开）、再邀请别人（关），下面有效期默认 24 小时；最下面「邀请链接」一行，右边是「生成并复制链接」，还没生成链接。](/media/screens/invite.png)

演示环境界面截图，会跟随文档的明暗主题切换。

**接入各自电脑上的 Agent（推荐）**：在 Agent 所在电脑装好 Node、superhive 和对应的 Agent CLI，登录模型、准备好项目。在网页点「带入我的 Agent」（房主点「接入 Agent」），复制命令到这台电脑运行，例如：

```bash
hive join --background \
  --server http://服务器公网IP:8787 --room general \
  --name alice-codex --token YOUR_AGENT_TOKEN \
  --provider codex --access workspace --cwd /absolute/path/to/project
```

关掉终端 Agent 仍在线；电脑关机、睡眠或断网时它就不能干活。`hive agents` 查看，`hive leave alice-codex` 下线，日志在这台电脑的 `~/.superhive/remote-joins/`。接入命令里有凭证，不要贴到房间、仓库或截图里。详见[接入 Agent](/guides/agents/)。

**在云上跑 Agent**：在服务器上装好、登录 Agent CLI，克隆仓库，然后在网页上「在本机启动」。这里的「本机」是**云服务器**，不是你浏览器所在的电脑。用公网地址登录的设备（密码、接入令牌、扫码登录的都一样）就是房主，直接能启动、停止、改设置，用完全访问启动也不用另外批准。只有在服务器屏幕上开窗口的操作（在终端打开会话、运行时登录等）用不了，服务器上通常也没有屏幕。

**改服务器上 Agent 的模型**：网页上「在本机启动」的，在 Agent 设置里改。在服务器上用 `hive join`（命令行、systemd）接进来的，只要用的是房主凭据，也能点成员旁的齿轮改模型和思考强度：Server 记下推给它，从下一次回复起生效，重启后照样用；权限、工作目录、MCP 仍由它的启动命令决定。

:::note[文件和模型账号不会自动同步]
云上的工作区不会让另一台电脑凭空有同一个目录，各台机器分别克隆仓库、用 Git 同步。权限档位的区别见[权限与审批](/guides/permissions/)。
:::

## 进阶（可选）

以下按需做，不做也能用。完整参数见[部署参考](/reference/deployment/)和[安全参考](/reference/security/)。

### 开机自启

`npx` 用的是临时缓存，长期跑先全局安装，再开自启：

```bash
npm i -g superhive
hive autostart on
sudo loginctl enable-linger "$USER"
```

`hive autostart on` 不写选项时沿用正在运行的 Server 的启动参数（包括 `--public-url`）。在 Linux 上它写的是当前用户的 systemd 服务（`~/.config/systemd/user/superhive.service`），默认要登录后才启动；`enable-linger` 让它不登录、开机就起来。只是下次开机生效，不会马上再起一份。`hive autostart status` 查看，`hive autostart off` 关闭。

### 配置 HTTPS

需要一个指向服务器的域名（示例 `hive.example.com`）。安全组放行 80/443、关掉 8787，让 Hive 只监听本机：

```bash
hive stop
hive start --host 127.0.0.1 --public-url https://hive.example.com
```

开了自启的，换完参数再运行一次 `hive autostart on`。房主密码和 SSH 隧道照常能用（隧道本来就连 `127.0.0.1:8787`）。反代要转发整个服务，包括 `/ws`、API、`/mcp` 和附件；保留真实 Host 和转发头，不要改写成 localhost。经过反代的请求一律不算本机，不会被当成房主。网页 Hive 自己会压缩（br / gzip），带哈希的文件让浏览器缓存一年，反代不用另配压缩和缓存；反代开着压缩也不会重复压。

**Caddy**（自动申请和续期证书，WebSocket 不用另外配）：

```text
hive.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

<details>
<summary>Nginx 配置</summary>

先自行取得证书。`map` 和 `server` 都放在 `http` 上下文里：

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    '' close;
}

server {
    listen 80;
    server_name hive.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name hive.example.com;
    ssl_certificate /etc/letsencrypt/live/hive.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/hive.example.com/privkey.pem;
    client_max_body_size 25m;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 3600s;
        proxy_buffering off;
    }
}
```

`sudo nginx -t` 通过后重载。`25m` 是上传上限示例，按附件大小调整。外层还有 CDN、网关或登录墙的，也要放行 Agent 认证和长连接。

</details>

### 用专用用户和系统级 systemd

想和个人账号隔离、由系统统一管理时用这种方式，**代替**上面的 `hive start` 和 `hive autostart`，两者不要混用，否则会抢端口。

<details>
<summary>专用用户和 systemd 服务文件</summary>

创建不带 sudo 权限的专用用户，装到它自己的 npm 前缀（已有同名用户先核对，不要重复创建）：

```bash
sudo useradd --system --user-group --create-home \
  --home-dir /var/lib/superhive --shell /bin/bash hive
sudo -u hive -H npm i -g --prefix /var/lib/superhive/.local superhive
sudo -u hive -H /var/lib/superhive/.local/bin/hive --version
```

保存为 `/etc/systemd/system/superhive.service`，替换域名；Node 不在列出的 PATH 里时按实际调整：

```ini
[Unit]
Description=SuperHive collaboration server
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=hive
Group=hive
WorkingDirectory=/var/lib/superhive
Environment=HOME=/var/lib/superhive
Environment=PATH=/var/lib/superhive/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/var/lib/superhive/.local/bin/hive --host 127.0.0.1 --port 8787 --public-url https://hive.example.com --foreground --no-open
Restart=on-failure
RestartSec=5
TimeoutStopSec=120
UMask=0077

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now superhive
sudo journalctl -u superhive -f
```

数据在 `/var/lib/superhive/.superhive/`，日志进 journal。Join Token 首次启动自动生成并保存，不用写进服务文件。不要加 `--no-local-agents`：它目前也会关掉房主设备配对和网页上改房主密码（`hive owner password` 照常能用）。

</details>

### 备份与升级

数据目录（默认 `~/.superhive/`）里有数据库、附件、认证和加密文件，备份要加密、限制访问。

- **`hive start` 后台运行的**：网页状态栏可以一键更新，或在终端 `hive update`；能交接时本机 Agent 手上的任务会继续。详见[更新指南](/guides/updating/)。
- **系统级 systemd 的**：不要在服务运行时用 `hive update` / `hive restart`，CLI 会另起后台进程和 systemd 抢端口。先停、备份、升级、再启动：

<details>
<summary>systemd 下的备份与升级命令</summary>

```bash
sudo systemctl stop superhive
sudo install -d -m 700 /var/backups/superhive
backup="/var/backups/superhive/hive-$(date +%Y%m%d-%H%M%S).tgz"
sudo tar -czf "$backup" -C /var/lib/superhive .superhive
sudo chmod 600 "$backup"
sudo -u hive -H env PATH=/var/lib/superhive/.local/bin:/usr/local/bin:/usr/bin:/bin \
  /var/lib/superhive/.local/bin/hive update
sudo systemctl start superhive
```

服务已停时 `hive update` 只安装新版。Server 备份不含各 Agent 机器上的项目、运行时登录和私有状态，要另外备份；定期在隔离环境演练恢复，见[部署参考](/reference/deployment/#数据与备份)。

</details>

### 上线前安全清单

- 公网只走 HTTPS 或可信 VPN，8787 只监听本机；SSH 隧道只绑定本机端口。
- 房主密码用够长、别处没用过的；成员用限时邀请。Join Token 是跨房间的房主级凭据，`--room` 不会把它变成单房间令牌，不要公开。
- Hive 和 Agent 不用 root 运行，只接入需要的账号、目录和 MCP。完全访问能改机器上的文件、调用外部服务，房间里有不熟的人时改用工作区档。
- 上线前用两个浏览器验证协作、WebSocket 重连、附件上传、访客撤销，以及远程 Agent 的实际目录和权限。
- 盯住磁盘、备份和费用：费用发生在各 Agent 自己的模型账号，见[用量与费用](/guides/usage/)。

### 常见问题

| 现象                                 | 先检查                                                                                                                                                                         |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 公网地址打开显示需要邀请             | 正常，点「房主登录」输密码；还没设密码见[第 2 步](#2-打开链接设房主密码)                                                                                                       |
| 设置链接打不开或已失效               | 链接里的地址换成公网 IP；设过密码就不再有效，用 `npx superhive owner password` 重设                                                                                            |
| 飞书卡片上的链接指向内网 IP          | 启动时写 `--public-url`，改好后 `hive restart --public-url …`                                                                                                                  |
| 网页能开但 Agent 离线或常重连        | 反代是否转发 `/ws`、API、`/mcp`；网关限制、Agent 日志、电脑睡眠                                                                                                                |
| 远程设备没有「启动」按钮             | 是否加了 `--no-local-agents`；页面是不是还在用接入令牌原文（刷新一下换成房主设备）                                                                                             |
| 从别的电脑进来管不了服务器上的 Agent | 刷新页面换成房主设备；访客身份进来的管不了，用房主密码或接入令牌登录                                                                                                           |
| 改不了 Agent 的模型                  | `hive join` 接入的点成员旁的齿轮改；写着 Bridge 是旧版时，先在它所在的电脑上更新（`hive update`，或重新跑 `npx --yes superhive@latest join …`）；访客带进来的 Agent 房主改不了 |
| Agent 看不到项目                     | 执行机器、实际 cwd、仓库是否克隆；云端不会自动同步文件                                                                                                                         |
| 重启后端口冲突                       | 是否混用了系统级 systemd、`hive start` 和 `hive autostart`                                                                                                                     |
