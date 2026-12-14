---
title: 不在同一局域网：Tailscale 等
description: 伙伴不在同一局域网时，用 Tailscale 共享设备、只放行 Hive 端口，发邀请时选 Tailscale 地址；要 HTTPS 用 tailscale serve。
---

Hive 跑在你自己的电脑上，伙伴在别的城市、别的网络里，也能一起用：用 [Tailscale](https://tailscale.com/) 这类组网工具把他们的电脑和你的电脑连起来，不用在路由器上开端口，不用公网 IP。浏览器和 Agent 只需要连得上 Hive Server，伙伴之间不用互相连通。

## 第一步：把伙伴接进来

房主电脑和每个伙伴的电脑（或手机）都要装 Tailscale 并登录，只装房主这边对方打不开。然后二选一：

- **共享设备**（推荐）：在 Tailscale 管理后台的 Machines 页面找到这台电脑，用 Share 发邀请。伙伴用自己的 Tailscale 账号接受后，只看得到这一台电脑，看不到你 tailnet 里的其它设备。详见 [Sharing your machines](https://tailscale.com/kb/1084/sharing)。
- **拉进你的 tailnet**：伙伴成为成员。Tailscale 默认的访问规则让成员之间全通，要自己收紧。

再用访问规则只放行 Hive 的端口。例如共享进来的人只能访问 8787（用下面的 `tailscale serve` 时放行的是 443）：

```json
"grants": [{ "src": ["autogroup:shared"], "dst": ["*"], "ip": ["8787"] }]
```

规则写法以 Tailscale 的 [Grants 文档](https://tailscale.com/kb/1324/grants) 为准。

Hive Server 要听所有网卡：桌面客户端保持「允许局域网设备访问」开着（默认开）；`hive start` 默认就是。

## 第二步：发链接时选 Tailscale 地址

检测到这台电脑开着 Tailscale 后，下面几处会多一个「地址」选择，选 **Tailscale** 再复制：

- 邀请成员
- 「接入 Agent」弹窗里的命令
- 「在其他设备登录」的二维码（设置 → 设备）

邀请成员时选了 Tailscale，弹窗里会写一句「对方也得装 Tailscale，并加入你的网络或接受你共享的这台电脑」，提醒你链接不是谁都能打开。浏览器会记住这个选择；没开 Tailscale、只有局域网一个地址时不用选，邀请弹窗里会有一行「不在同一局域网？用 Tailscale」链到这一页。候选地址只有房主看得到，访客看不到你的局域网和 Tailscale 地址。

| 选项         | 地址                                  | 什么时候用                                             |
| ------------ | ------------------------------------- | ------------------------------------------------------ |
| 局域网       | `http://192.168.x.x:8787`             | 同一个 Wi-Fi 里的人                                    |
| Tailscale    | `http://机器名.tailnet名.ts.net:8787` | 开着 MagicDNS 时；共享给别的 tailnet 的人要用完整域名  |
| Tailscale IP | `http://100.x.y.z:8787`               | 对方打不开域名时试试；共享过去后对方那边的 IP 可能不同 |
| 对外地址     | 你填的「对外访问地址」                | 用了 `tailscale serve`、Cloudflare Tunnel 等           |

伙伴打开邀请链接加入。他们在房间里「带入我的 Agent」拿到的命令按他们打开页面的地址生成，不用改。房主自己在别的电脑上跑的 Agent，用「接入 Agent」里选了 Tailscale 的命令，或把 `--server` 换成 Tailscale 地址。

## 要 HTTPS：tailscale serve

系统通知等功能浏览器只在 HTTPS（安全上下文）里给；伙伴用 SuperHive 客户端打开（侧栏「加入别人的房间」粘贴邀请链接）时不受这个限制，由客户端替页面弹系统通知，见[消息与附件](/guides/messaging/)。要让浏览器也能弹，在房主电脑上运行：

```bash
tailscale serve --bg 8787
```

它会在 `https://机器名.tailnet名.ts.net` 上把请求转给本机的 8787，只有 tailnet 里的人（包括共享进来的人）能访问。Serve 要用 tailnet 的 HTTPS 证书，还没开时这条命令会给一个网页让你确认开启。`tailscale serve status` 查看，`tailscale serve reset` 清掉。命令以 [tailscale serve 文档](https://tailscale.com/kb/1242/tailscale-serve) 为准。

然后把这个地址告诉 Hive：

- 设置 → 设备 →「对外访问地址」，填 `https://机器名.tailnet名.ts.net`，回车或点「保存」。只能填 `http://` 或 `https://` 开头的地址，不带路径。
  - 桌面客户端：Server 会平滑重启，Agent 不断开。
  - npm 版（`hive start`）、开发模式（`pnpm dev`）：存好马上生效，不用重启。只有 Server 所在电脑上的房主能改。
- 命令行：`hive restart --public-url https://机器名.tailnet名.ts.net`。用启动参数（或 `HIVE_PUBLIC_URL`）设的以它为准，设置里只读。

用 Serve 时 Server 可以只听本机（关掉「允许局域网设备访问」），别的设备只能经 Serve 访问。经 Serve 转进来的请求带着转发头、Host 也不是本机地址，不会被当成本机房主；房主在别的设备上照常用房主密码或扫码登录。

## Funnel 要谨慎

`tailscale funnel` 会把服务暴露到整个公网，谁拿到地址都能打开登录页，只靠邀请链接、Join Token 和房主密码把关。确实要用时：先设一个足够长的房主密码，邀请设短有效期，不用了就关掉。Funnel 的端口、平台限制见 [Funnel 文档](https://tailscale.com/kb/1223/funnel)。

## 备选：Cloudflare Tunnel

伙伴不用装任何客户端也能打开 https 地址。

- `cloudflared tunnel --url http://localhost:8787` 是临时隧道（quick tunnel），给一个随机的 `trycloudflare.com` 地址：拿到地址的人都能打开，每次启动地址都会变，不支持 SSE（Agent 的 Hive 工具会用不了），只适合试一下。
- 长期使用按 Cloudflare 文档建命名隧道并配好访问策略，地址同样填到「对外访问地址」或 `--public-url`。

## 注意事项

- **房主电脑睡眠时所有人都会断开**：组网和隧道只是转发，Server 还在房主电脑上。「熄屏后保持在线」能减少空闲睡眠，合盖睡眠不在覆盖范围内，见[任务状态与恢复](/guides/tasks/#server-重启与睡醒保护)。需要长期在线请看[云端部署与多人共用](/guides/cloud-deployment/)。
- 邀请链接有效期内谁拿到都能用，只发给要邀请的人；带凭据的接入命令不要贴到公共房间。更多见[房间与成员](/guides/rooms/)和[安全边界](/reference/security/)。
