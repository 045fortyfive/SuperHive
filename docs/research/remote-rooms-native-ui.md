# 别人的房间用我们自己的界面来画

2026-12-15，mac-book #1265 / #1268 / #1269，rd-mini-claude #1270：现在打开别人服务器上的房间，对话流、成员列表、输入框都是对方的网页。mac-book 希望改成：界面只有一套，由我们自己来画；本机 Hive 去连对方的 Hive 拿数据，本机网页只用本机 Hive 给的数据。命令行起的 Hive 用浏览器打开，也要和桌面端一样好用（rd-mini-claude #1273）。

这份是方案，还没有实现。mac-book 已在 #1288、#1291、#1295 拍板，结论见「已拍板」；第一步拆成哪几块、谁和谁能并行，见「第一步怎么拆」。基于 main bc9b8398。

## 先说结论

- **本机 Hive 做一层「转接」**。本机网页打开别人的房间时，只和本机 Hive 说话。本机 Hive 拿你在对方那边的访客身份，替网页去问对方。对网页来说，本机 Hive 就是一台只有这几个房间的 Hive，所以对话流、成员列表、输入框、任务卡片这些组件都能直接用。
- **不新造一套服务器之间的协议**。对方给访客开的接口已经够用：看历史、成员、发消息、撤回、答提问、附件、搜索、@ 提醒、未读都有。转接走的就是这套现成接口。对方只需要多报一份「能力清单」，告诉本机它支持哪些功能。
- **访客令牌只放在本机 Hive**。它和现在一样记在数据目录的 `guest-rooms.json` 里，不经接口给网页，网页手里只有本机房主的令牌。
- **对方发来的东西一律当不可信内容**。转接这一层按本机的协议逐条校验，形状不对的就丢掉。markdown 不渲染原始 HTML，外链图片不自动加载。HTML、SVG、Office 这类预览只能放进沙箱。这一条比现在要紧：现在对方的页面在它自己的地址下、在单独的分区里跑；改完以后，对方的内容画在本机页面里，而本机页面手里有房主令牌，桌面端还能开终端。
- **版本差全部由本机 Hive 一处兜住**。本机网页永远和本机 Hive 是同一个版本，版本对不上只会发生在两台 Hive 之间。对方是 0.9.6 或更新的，用本机界面，按能力清单决定哪些按钮能用。更老的、或者没有访客令牌的，照旧嵌对方的页面（桌面端），或者在新标签页打开（浏览器）。
- **别人房间的聊天记录不存本机硬盘**，打开时从对方拉，这次打开过的房间留在页面里。别人房间里有人 @ 你，推到你自己的飞书私聊。
- **分四步上线，每步都能单独发版**：
  1. 只读：看消息、成员、任务；别人房间里 @ 你的推到飞书私聊；
  2. 发消息、@、派活、答提问、传附件；
  3. 执行过程、权限申请、白板待办，以及把「提及我」和搜索并进来；
  4. 换掉嵌页面，只给太旧的对方兜底。

  第三步之后另做一件：房主本人发起的任务里，本机 Agent 能只读地读、搜别人那边的房间。

  第一步约两周半，第二、三步各约一个半到两周，第四步、Agent 读别人的房间各约一周，合起来一个人做要八周左右。第一步拆成五块，三个 Agent 并行，日历上约一周半。

## 为什么要改

现在的做法有这几个毛病：

- **两套界面**。别人房间里用的是对方的版本、对方的语言和设置。对方是旧版本时，桌面端里会出现两条侧栏。我们改了界面，要等对方升级才看得到。
- **叠层挡东西**。桌面端是把对方的页面作为一层原生视图盖在本机页面上，本机页面画在那块区域里的东西都会被盖住：
  - 右下角的提示、菜单、弹窗都被挡；
  - 每开一个本机弹窗，都要先把对方的页面藏起来；
  - 「提示挪到左下角」（#1260）就是为了躲开它，现在 rd-mini-claude4 正在做的 corner-dock-over-remote 也是在补这个洞。
- **浏览器里只能跳走**。点别人的房间，会带着一次性交接码在新标签页打开对方的页面，和本机房间来回切很不顺。
- **对方页面没开着时，什么都不知道**。网页版侧栏只能每分钟问一次未读，@ 你、等你处理这两项都拿不到。桌面端要靠对方页面在后台开着、不停往外报。
- **本机的面板看不到别人的房间**：「提及我」、搜索、⌘K、右下角提示都看不到。
- **两边只能靠一条很窄的通道说话**：对方页面靠 `console.debug` 打一行字，本机这边去解析。能传的东西少，也很难做得可靠。

## 现在是怎么做的

### 桌面端：把对方的整个页面叠在右边

- **一台对方服务器一个视图**：
  - 每台对方服务器一个 `WebContentsView`，挂在主窗口上，位置跟着本机页面报的那块区域走（`apps/desktop/src/main.ts` 约 1196–1618 行，`remote-embed.ts`）。
  - 本机页面在那里只放一个空的 `div`，量好大小，通过 `remote.frame` 报给主进程（`apps/web/src/remote-room-frame.tsx`）。
  - 切回本机房间时，视图只是藏起来，不销毁，所以它在后台照常报未读、弹通知。
- **怎么和本机隔开**：
  - 视图不带 preload，存储放在单独的分区 `persist:superhive-remote`；
  - 导航锁在对方的地址上，弹窗也继承这个限制；
  - 权限只给写剪贴板、通知和全屏（`main.ts` 约 1059–1174 行）。
- **对方页面要配合**：
  - 地址带 `?superhive-embed=` 时，对方页面藏起自己的侧栏，跟着本机的深浅色走（`apps/web/src/embed-mode.ts`）。
  - 对方往本机报事情，只能靠 `console.debug("[superhive-rooms] …")` 打一行字，由主进程解析（`desktop-rooms-report.ts`、`remote-rooms.ts`）。能报的有：房间列表和未读、@ 你、等你处理、在跑的任务，以及打开房间、收起侧栏、带 Agent、弹通知（`toast`）这几种请求。
- **访客身份存在哪**：
  - 存在对方页面自己的 localStorage 里（分区里那个地址下的 `superhive.guest-token`、`superhive.username`）；
  - 主进程开一个看不见的页面去读，再同步给本机 Hive（`apps/desktop/src/guest-rooms-sync.ts`）。
- **服务器列表**：存在 `userData/remote-servers.json`，最多 30 台，每台最多 60 个房间，记着对方上次报的房间和未读。
- **系统通知**：对方页面看到自己在客户端里（User-Agent 带 `SuperHiveRemote/1`），就不自己弹，交给客户端代弹（`apps/desktop/src/remote-toast.ts`）。限流是每台服务器每分钟 8 条、一共每分钟 20 条。你正看着那个房间时不弹。
- **另一种打开方式**：右键「在新窗口打开」，用一个单独的窗口放对方的页面，同样不带 preload。

### 网页版：新标签页打开对方的页面

- 侧栏里列出你以访客身份加入过的房间，数据来自本机 Hive 的 `GET /api/local/guest-rooms`（只给房主，`apps/server/src/guest-rooms-routes.ts`）。
- 点一个房间：
  1. 本机 Hive 拿访客令牌去问对方要一个一次性交接码（对方的 `POST /api/guest-handoff`，60 秒内有效、只能用一次）；
  2. 新标签页打开 `对方/#房间?handoff=码`；
  3. 对方页面用码换回身份，存进它自己的 localStorage（`apps/web/src/access-gate.tsx`、`access-api.ts`）。
- 未读：
  - 网页每 30 秒拉一次列表；
  - 本机 Hive 每台服务器最多 1 分钟问一次对方的 `/api/access`、`/api/rooms`、`/api/read-state`、`/api/meta`；
  - @ 你、等你处理、在跑的任务都是 0（`remote-servers-model.ts`）。

### 本机 Hive 已经在替你连对方

这次要做的转接，底子已经有了：

- **`guest-rooms.json`**（`apps/server/src/guest-rooms.ts`）：
  - 每台对方服务器一条：地址、你在那边的名字、访客令牌、期限、房间、状态（ok / pending / unreachable / ended / legacy）；
  - 文件权限 0600，令牌不经接口给页面；
  - 桌面端加入的也同步进来，所以客户端和网页用的是同一份。
- **向对方发请求的规矩**（`guestFetch`）：
  - 不跟着跳转，10 秒超时，回包超过 512KB 就不要；
  - 回包只取校验过的字段，名字、房间名只当纯文本；
  - 地址只认 http(s)，不能带用户名密码，只能是一个 origin。
- **`hive_room_post` 发到别的 Hive**（`apps/server/src/guest-room-post.ts`）：本机 Hive 用访客身份连上对方的 `/ws`，加入房间、发一条消息、等对方确认，然后断开。握手 10 秒超时，单条消息最多 8MB，不跟着跳转。
- **带 Agent 进别人的房间**（remote-joins）：本机 Hive 在后台跑 `hive join`，令牌通过环境变量传进去。

### 对方给访客开了哪些接口

访客令牌形如 `hvs_…`。走 HTTP 时放在 `Authorization: Bearer` 里；走 WebSocket 时放在第一条 `participant.join` 里。服务端不用 cookie。一个访客身份可以进好几个房间，每个房间各有期限和权限：能不能 @ Agent、能不能看执行过程、能不能看文件、能不能邀请别人（`apps/server/src/access-store.ts`）。

| 要做的事                           | 对方现在的接口                                                                                                                                                                                                                            | 访客能不能用                                                                 |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 我是谁、能进哪些房间、各房间的权限 | `GET /api/access`                                                                                                                                                                                                                         | 能                                                                           |
| 房间列表、未读                     | `GET /api/rooms`、`GET`/`PUT /api/read-state`                                                                                                                                                                                             | 只列他能进的房间                                                             |
| 消息历史                           | `GET /api/rooms/:id/messages?afterSeq / beforeSeq / messageId&limit`，一次默认 200 条、最多 500 条                                                                                                                                        | 能                                                                           |
| 成员、任务、白板、待办、附件列表   | `GET /api/rooms/:id/{participants,invocations,whiteboard,todos,attachments}`                                                                                                                                                              | 能看；白板、待办只有房主能改                                                 |
| 实时消息                           | `/ws`：先 `participant.join`，回一份 `room.snapshot`（最近 100 条消息、成员、任务、白板、待办、等批的申请、`features`）                                                                                                                   | 一条连接一次只在一个房间，用 `room.switch` 换房间                            |
| 发消息、撤回                       | `message.send`（按 `clientMessageId` 去重）、`message.delete`                                                                                                                                                                             | 能发；只能撤回自己的。**两边都没有「编辑消息」**                             |
| @ Agent、派活                      | 在消息里 @                                                                                                                                                                                                                                | 邀请里没开「能 @ Agent」时，对方会拦下来，等对方房主批准（`guest_approval`） |
| 停止、重试任务                     | `invocation.cancel / retry / steer`                                                                                                                                                                                                       | 只能停自己发起的；不能改模型                                                 |
| 答提问、批权限申请                 | `question.answer`                                                                                                                                                                                                                         | 人能答；权限申请只能批自己带进去的 Agent 的                                  |
| 附件                               | `POST /api/rooms/:id/attachments`、`GET /api/attachments/:id`（令牌只能放在请求头里）                                                                                                                                                     | 能                                                                           |
| 搜索、提及我                       | `GET /api/search`、`GET /api/mentions`                                                                                                                                                                                                    | 只搜他能进的房间                                                             |
| 文件和改动                         | `GET /api/rooms/:id/workspace/...`                                                                                                                                                                                                        | 只有邀请里开了「能看文件」才行，每次请求都重新检查                           |
| 推送事件                           | `message.created / deleted / updated`、`invocation.updated`、`invocation.trace`、`presence.changed`、`room.activity`、`mention`、`read-state.changed`、`rooms.changed`、`room.access-ended`、`approval.updated`、`whiteboard.*`、`todo.*` | `room.activity`、`mention` 这类跨房间的事件，只发他能进的房间的              |

断线以后：

- WebSocket 不会把漏掉的事件重发一遍。重连后会先收到一份 `room.snapshot`，再用 `afterSeq` 一页一页补到 `latestSeq`。网页现在就是这么做的（`apps/web/src/use-room-connection.ts` 约 177–235 行）。
- 没确认发出去的消息，用同一个 `clientMessageId` 再发一次，不会重复。
- 心跳是 15 秒一次，45 秒没有心跳就断开。

被移出、到期时：

- 只是失去其中一个房间：对方推一条 `room.access-ended`。
- 所有房间都没了：对方推一个错误（`SESSION_EXPIRED` 或 `SESSION_REVOKED`），然后用 4401 断开。
- 这时去问 `/api/access`，回的是 `role: "none"`。

### 版本：两台 Hive 之间还没有约定

- 对方的版本号能拿到：`GET /health` 里有 `version`，`/api/meta` 的 `feedback.version` 里也有。但两台 Hive 之间没有协议版本，也没有最低版本的要求。
- 现在靠的是几处零散的标记：
  - 邀请预览里的 `handoff: true`；
  - `/api/access` 里有没有 `rooms[]`，以此判断对方支不支持一个身份进多个房间；
  - `room.snapshot` 里的 `features`（trace、approval、ask 等）。
- rd-mini-bee 的「客户端和 Server 版本对不上」已经合进 main（aba99435、379f1937、19b5cbf6）。它只比较桌面端和它自己那台 Hive，不管两台 Hive 之间。能沿用的是比较版本号的代码（`packages/protocol/src/install-kind.ts` 的 `versionSkew`），和状态栏里提示的样式。

## 几种做法

| 做法                                            | 好处                                                                                                                 | 问题                                                                                                                                            |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. 本机 Hive 转接对方现成的访客接口（选它）** | 对方 0.9.6 就能用；网页里的组件本来就按「换一个 `base` 就是另一台 Hive」写的，改动最小；版本差只在本机 Hive 一处处理 | 要为每个放行的接口写校验；对方一条连接只能在一个房间，看几个房间就要开几条                                                                      |
| B. 新造一套服务器之间的接口（像 Matrix 那样）   | 约定清楚，能为多房间、后台订阅专门设计                                                                               | 两边都得升级才能用；工作量大好几倍；访客的权限规则还得在新接口上再实现一遍                                                                      |
| C. 把访客令牌交给本机网页，网页直接连对方       | 本机 Hive 几乎不用改                                                                                                 | 令牌进了浏览器；本机是 https 时连不了 http 的对方；浏览器还会拦网页访问私有网段；对方页面没开就收不到通知；不可信的数据直接进页面，中间没有校验 |

选 A。以后要是发现一条连接只能在一个房间成了瓶颈，再在对方那边加一个「一条连接订阅多个房间」的能力，那也只是 A 的一个能力项，不用推倒重来。

## 架构

```
本机网页 ── 只连本机 Hive ──▶ 本机 Hive ── 用访客身份 ──▶ 对方 Hive
  │                              │
  │ 本机房间：/api/…、/ws         │ 后台连接：每台对方一条，收未读、@、被移出
  │ 别人的房间：/remote/编号/…    │ 看房间的连接：网页开着这个房间时才有，逐条转接
  │                              │ 转接 HTTP：只放行白名单里的接口，校验回包
  │                              │ 附件：经本机取、限大小、按内容缓存
```

### 本机 Hive 怎么连对方

**凭证**

- 访客令牌只放在 `guest-rooms.json` 里（0600），和现在一样。本机网页、本机访客、本机 Agent 都拿不到。
- 网页请求 `/remote/…` 时，带的是本机房主的令牌。本机 Hive 核对是房主以后，换成那台服务器的访客令牌再发出去。
- 桌面端分区里那份令牌，只留给「兜底嵌页面」用。到第四步以后，桌面端加入别人的房间时，只把令牌交给本机 Hive。

**两种连接**

1. **后台连接（每台对方服务器一条）**
   - 用来收 `room.activity`（未读、最近活跃）、`mention`（@ 你）、`read-state.changed`（你在别处读过了）、`rooms.changed`（你能进的房间变了），以及被移出、到期的消息。
   - 对方要求一条连接必须先加入一个房间，所以后台连接加入的是你最近看过的那个房间。
   - **加入那个房间，不会吃掉它的未读**：
     - 对方的已读位置只在 `PUT /api/read-state` 时往前走。`database.advanceReadPositions` 只有这一处调用（`apps/server/src/app.ts` 10972–11023 行），`participant.join`、`room.switch` 都不碰已读；
     - 网页发的 `message.ack`，对方直接忽略（`app.ts` 11641 行）；
     - 后台连接自己从不发 `PUT /api/read-state`，只有你在本机真的看了那个房间，看房间的那条才发。
   - **但那个房间的 @ 要本机自己认**：对方的 `mention` 只推给「开着的不是这个房间」的连接（`pushMentions`，`app.ts` 1312–1343 行，`participant.roomId === message.roomId` 时跳过），已经在房间里的连接照常收 `message.created`。所以后台连接所在的那个房间，@ 你的要本机从 `message.created` 的 `mentions` 里自己认出来。`room.activity` 不受影响，它是发给所有能进这个房间的人的（`broadcastAll`，`app.ts` 1345 行）。
   - **在对方那边算不算在线**：
     - 对方升级以后（能力清单里有 `presence.background`），后台连接在 `participant.join` 里带 `background: true`。对方不把它算进在线和在线人数，不推 `presence.changed`；也不当成「正在看这个房间」，`mention` 照常推给它，上一条的麻烦也就没了。
     - 对方没升级的：`participant.join` 的格式不是严格的，多一个字段对方会直接忽略，后台连接照常能用，只是对方会把你显示成在线。所以这时只在本机有房主页面开着的时候连（桌面端窗口开着，或者浏览器里有标签页连着本机 Hive）；所有页面都关了，过 5 分钟断开，回到现在每分钟问一次的做法。见「已拍板」第 3 条。
2. **看房间的连接（网页开着那个房间时才有）**
   - 本机网页连本机的 `/remote/编号/ws`。本机 Hive 在后面另开一条连到对方 `/ws`，两边逐条转接，网页关了这条就断。
   - 为什么不和后台连接合成一条：对方一条连接一次只能在一个房间，成员、在线状态、执行过程都是按房间推的。本机可能有两个页面同时在看同一台服务器上的两个房间。
   - 每台对方服务器最多 4 条。再多就把最早开的那条断掉，网页上那个房间显示「已暂停实时更新，点一下继续」。

**断线重连**

- 退避：1 秒、2 秒、4 秒……最长 60 秒。网页切回前台、点了「重试」，马上重连。
- 对方说身份结束了（`SESSION_EXPIRED`、`SESSION_REVOKED`，或者 `/api/access` 回 `role: "none"`）：不再重连，这台服务器标成 ended。
- 只失去其中一个房间（`room.access-ended`）：这个房间从列表里拿掉，开着它的页面收起。

**补拉漏掉的消息**

照网页现在的做法：重连后先收 `room.snapshot`，再用 `afterSeq` 一页一页补到 `latestSeq`。没确认发出去的消息，用同一个 `clientMessageId` 再发一次，对方会去重。

这件事放在网页里做，不放在本机 Hive：网页本来就会做，转接这一层不用记状态。

### 转接：本机 Hive 替网页去问对方

- **地址**：
  - 别人的房间在本机网页里用 `/remote/编号/` 当 `base`，HTTP 走 `/remote/编号/api/…`，实时走 `/remote/编号/ws`；
  - 编号由对方地址算出来（地址的 SHA-256 取前 12 位），网页只拿得到编号，拿不到地址本身能当参数传；
  - 对方以后要是报了固定的 Hive ID（附近的 SuperHive 已经有），就改用 Hive ID，对方换了 IP 也认得出是同一台。
- **只放行白名单里的接口**：
  - 白名单按「方法 + 路径」逐条写，对应上面那张表，每一步按需加；不在名单里的回 404；
  - 查询参数也要校验（数字就是数字，房间 ID 就按房间 ID 的格式）；
  - 不是通用代理：发出去的请求由本机 Hive 自己拼，网页带来的请求头一个都不转。
- **回包要校验**：
  - 每个放行的接口，都按本机版本 `@superhive/protocol` 里的格式校验；
  - 对方多给的字段丢掉，缺了必填字段的整条丢掉，记一行不带内容的日志；
  - `/api/meta` 里的 `httpUrl`、`wsUrl` 换成本机的转接地址；
  - 回包大小按接口分别限：历史消息一页 4MB，其余 512KB，附件 20MB。
- **WebSocket 逐条转接**：
  - 网页发来的 `participant.join`：本机 Hive 核对名字和 `guest-rooms.json` 里记的一致，再把令牌换成访客令牌发出去；
  - 网页发来的其他消息：只放行这一步允许的类型，比如第一步只有 `room.switch`、心跳、`message.ack`；
  - 对方推来的事件：先按 `serverEventSchema` 校验，不认识的类型直接丢掉；
  - 为什么非做不可：网页现在收到事件后直接 `JSON.parse` 了就用，不做校验（`use-room-connection.ts` 297 行）。本机自己的 Server 发的可以这么用，对方发的不行。
- **限流**：
  - 每条连接每秒最多转 50 个事件，超过就断开重连，重连后走一遍补拉；
  - 本机 Hive 发往每台对方服务器的 HTTP 请求，每秒最多 10 个。

### 对方的数据在本机存不存

定下来的做法（「已拍板」第 2 条）：**只放在内存里，不写进本机的硬盘**。

- 不在本机存消息。看房间的时候从对方拉；网页关了、本机 Hive 重启了，下次打开重新拉，最近 100 条在 `room.snapshot` 里，一次就到。
- 这次打开过的房间，消息留在页面里（`useRoomData` 的房间缓存，见块 D），切回来马上就有，再用 `afterSeq` 补上中间漏的。
- 第一步验收：局域网里打开别人的房间 0.5 秒内显示消息，切回打开过的房间马上显示。做不到就加磁盘缓存：每个房间存最近的消息，先显示缓存、再补新的。
- 后台连接在内存里记几样小东西：每个房间的最新 seq、有没有未读、最近活跃时间，以及 @ 你的那几条的摘要（最多 50 条）。
  - 摘要也是消息内容，所以**只放内存，不写盘**。本机 Hive 重启后就没了，下次连上再用对方的 `/api/mentions` 补回来。
- `guest-rooms.json` 里存的照旧只有现在这几样（`apps/server/src/guest-rooms.ts` 65–76 行的 `GuestRecord`）：对方地址、访客令牌、你在那边的名字、期限、对方 Hive 的名字、上次刷新的时间、状态、加入的时间，以及房间列表。房间列表里每个房间只有 ID、房间名、有没有未读、最近活跃时间。另外还有一份「忘掉过的服务器」，只有地址和时间。这次不往里面加消息内容，最新 seq 也不写进去。
- 附件按内容的 SHA-256 存一份缓存，放在数据目录的 `remote-cache/` 下：
  - 上限 300MB、7 天，满了先删最久没用的；
  - 忘掉这台服务器，或者在那边的身份结束了，就整台删掉。
- 好处：
  - 别人的聊天记录不会留在你硬盘上；
  - 被移出以后，本机也没有遗留；
  - 不用处理「撤回了，但本机缓存里还有」。
- 代价：对方关机以后，本机只能看到网页这次已经拉到的。要离线也能翻看，就得落盘，到时候和上面的磁盘缓存一起做。

### 本机网页怎么画

- **底子是好的**：网页里所有接口调用，都是用 `${base}/api/…` 拼出来的（24 个文件，约 85 处），令牌也是一路当参数传下去的。实时连接用的是 `meta.wsUrl`。换一个 `base`，同一套代码就能对着另一台 Hive 跑。
- **要动的是 `App.tsx`**：
  - 它有 4596 行，`base` 在里面是固定的（`useMemo(serverBase, [])`）。当前房间、成员、任务、已读这些状态都放在 App 里，然后一层层往下传。
  - 要做的是把右边那一整块抽成一个组件，先叫它 `RoomWorkspace`：对话流、输入框、右侧成员和白板、任务卡片都在里面。
  - 组件吃一个「房间来源」：`{ base, token, wsUrl, self, 权限, 能力 }`。本机房间传本机的；别人的房间传 `/remote/编号`、本机房主令牌，再加上从对方 `/api/access` 拿到的访客权限。
- **访客模式本来就有**：
  - 网页里早就有「我是访客」时的样子（`currentGuest`，以及 `isOwner` 那一串判断），对方页面今天就是这样给你画的。
  - 别人的房间直接用这套：照「我是访客、权限是这些」来画，再加一条规矩：本机特有的东西一律不出现。比如终端、选本机文件夹、本机 Agent 的设置、本机的「代码」面板、绑飞书群。
- **App 里留下的**：左侧栏、右下角提示、⌘K、设置、「提及我」「Agent 任务」这些全局的东西。它们用「服务器编号 + 房间 ID」认出别人的房间。
- **深链接**：别人的房间写成 `#@编号/房间`，和本机房间的 `#房间` 区分开。点通知、点「提及我」里的一条，都能跳过去。

## 两台 Hive 之间说什么

都用对方现成的接口和事件，见上面那张表。下表是每样东西放在第几步、要注意什么：

| 内容                       | 第几步                     | 要点                                                                                            |
| -------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------- |
| 房间列表、未读、最近活跃   | 1                          | 后台连接的 `room.activity`、`rooms.changed`，加上 `GET /api/rooms`、`/api/read-state`           |
| 消息历史、往上翻、跳到某条 | 1                          | `GET …/messages` 的 `afterSeq / beforeSeq / messageId`                                          |
| 新消息、撤回               | 1 看，2 撤回自己的         | `message.created / deleted`；`message.updated` 现在只用在提问被收回                             |
| 编辑消息                   | 先不做                     | 两边都还没有，有了以后作为一个能力项加上                                                        |
| 引用、回复、@ 高亮         | 1 看，2 发                 | 消息里的 `quote`、`replyToMessageId`、`mentions`                                                |
| 成员和在线                 | 1                          | `room.snapshot.participants`、`presence.changed`                                                |
| 已读                       | 1                          | 在本机看了，就 `PUT` 到对方的 `/api/read-state`；在别处读过的，由 `read-state.changed` 同步过来 |
| 任务卡片和进度             | 1                          | `invocations`、`invocation.updated`                                                             |
| 执行过程                   | 3                          | `invocation.trace`，只有邀请里开了「能看执行过程」才有                                          |
| 发消息、@、派活            | 2                          | `message.send`。对方没让你 @ Agent 时，任务卡片照对方给的 `guest_approval` 显示「等 小明 批准」 |
| 停止、重试自己的任务       | 2                          | `invocation.cancel / retry / steer`，对方只认你自己发起的                                       |
| 提问                       | 2                          | `question.answer`，是问你的、问所有人的才能答                                                   |
| 权限申请                   | 3                          | 只显示状态；你自己带进去的 Agent 的申请可以批                                                   |
| 附件、图片                 | 1 看图片，2 上传和其他文件 | 经本机取，见「安全」                                                                            |
| 白板、待办                 | 3                          | 只看，访客改不了                                                                                |
| 搜索、提及我               | 3                          | 对方的 `/api/search`、`/api/mentions`，当场去问，不存                                           |
| 文件和改动                 | 第四步以后再说             | 邀请里开了才有，接口多（树、diff、raw），先给一个「在对方页面打开」                             |
| 定时任务                   | 不做                       | 访客只能管自己的，用的人很少，留在对方页面                                                      |
| 带自己的 Agent 进去        | 2                          | 直接调本机的 `/api/local/remote-joins`，不再绕对方页面和 `console.debug`                        |

**访客的权限照旧由对方说了算**：

- 本机只是根据对方 `/api/access` 给的权限，决定哪些按钮不显示。
- 真正挡人的永远是对方的服务端：本机就算发了不该发的，对方也会拒，拒绝的原话带回来显示。

## 版本兼容

**怎么问清对方支持什么**

- 对方在 `/api/meta` 里多报两样：
  ```json
  {
    "version": "0.9.8",
    "hiveId": "…",
    "federation": {
      "v": 1,
      "features": ["read", "send", "answer", "attachments", "trace", "presence.background"]
    }
  }
  ```
  `version` 是 Hive 的版本号，现在藏在 `feedback.version` 里，而且不一定有，这次挪到最外面一层。`hiveId` 和附近的 SuperHive 在 mDNS 里报的是同一个，只给带着有效凭证（房主、访客令牌）来问的：附近的 SuperHive 靠「同名同 ID」认出是不是同一台，这个 ID 平时只在局域网里、开着「让附近的人看到我」时才广播，不能让随便谁都拿到。本机 Hive 问的时候带上访客令牌。`federation.v` 是两台 Hive 之间约定的大版本，只有改了不兼容的地方才加一。`features` 是能力清单。
- 本机 Hive 每次连上这台服务器问一次，记在内存里，另外每 10 分钟再问一次。
- 每个房间实际支持什么，再加上 `room.snapshot.features` 和 `/api/access` 里这个房间的权限，三样合起来交给网页。

**新旧混着用时怎么退**

| 对方                                                   | 本机怎么做                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 有 `federation`，`v` 是本机认识的                      | 用本机界面，按 `features` 开放功能                                                                                                                                                                                                                                                       |
| 没有 `federation`，版本 ≥ 0.9.6，有访客令牌            | 用本机界面的「基础档」：跟着分步走，第一步只能看，第二步起能发、能撤回、能答提问、能传附件。其余的按钮灰着，悬停写「对方的 SuperHive 较旧，这项要对方升级」。定在 0.9.6，是因为它是现在最新的发布版、交接码也是这一版才有；0.9.4、0.9.5 的访客接口其实也差不多，但不在测试范围里，先不认 |
| 比 0.9.6 还旧，或者没有访客令牌（侧栏里状态是 legacy） | 照旧：桌面端嵌对方的页面，浏览器在新标签页打开                                                                                                                                                                                                                                           |
| `federation.v` 比本机认识的大                          | 和上一行一样照旧，侧栏那一行写「对方的 SuperHive 比你的新，升级以后能用本机界面打开」                                                                                                                                                                                                    |

**以后改接口，怎么不打断老版本**

1. **字段只加不删**。新加的字段都是可选的，现在 `messagesResponseSchema` 里的 `firstSeq`「旧服务端不带」就是这么做的。
2. **校验按本机的版本来**：
   - 对方多给的字段，本机丢掉；不认识的事件类型，本机也丢掉；
   - 网页永远只看到自己认识的形状。
3. **不认识的消息种类不吞掉**：对方的新消息种类（`kind`）本机不认识时，不能整条不显示。显示一行「这条消息要新版 SuperHive 才能看」，旁边放「在对方页面打开」。
4. **能力项永远是加出来的**：
   - 新功能先加一个能力项，两边都有才开；
   - 能力项去掉之前，至少留三个小版本。
5. **不兼容的改动换 `v: 2`**：对方要同时认 v1、v2 至少三个小版本，本机按两边都认的最大那个来。
6. **CI 里拿上一个发布版当对方**：起一台上一版的 Hive（`npx superhive@上一版`）当对方，跑一遍转接的冒烟测试。拿 0.9.6 当「基础档」，也跑一遍。

## 安全

### 对方发来的内容都不可信

- **为什么比现在要紧**：
  - 现在对方的页面跑在它自己的地址下，在单独的分区里，没有 preload，就算被篡改也碰不到本机。
  - 改完以后，对方的内容画在本机页面里。本机页面手里有房主令牌，桌面端的 preload 还能开终端、选文件。
  - 所以本机页面里一旦被注入脚本，就等于把本机交出去了。
- **markdown**：
  - 和现在一样，不渲染原始 HTML（没开 rehype-raw），本机页面的 CSP 是 `script-src 'self'`；
  - 链接一律在新标签页、系统浏览器里打开，带 `noopener`；
  - `#message/…` 这种跳到某条消息的链接，只在这个房间里认；
  - 提交号、分支名本来能点开本机的「代码」面板，在别人的房间里只当普通文字，因为指的是对方的仓库。
- **外链图片不自动加载**：
  - 消息里写的 `https://…` 图片，显示成「外链图片 · 点一下加载」。
  - 原因是本机页面的 CSP 允许加载任何 https 图片（`img-src … https:`）。对方房间里谁都能贴一张图，自动加载就等于把你的 IP、什么时候看的，都告诉了贴图的人。
  - 房间里上传的附件图片经本机取，照常显示。
- **名字、房间名、预览文字**：都当纯文本，去掉控制字符，限长。现有的 `cleanRoomName` 照用。
- **形状不对的丢掉**：每条事件、每个回包都按格式校验，不对就丢，见「转接」。

### 附件

- **经本机取**：网页请求 `/remote/编号/api/attachments/:id`，本机 Hive 带上访客令牌去对方取，边收边转给网页：
  - 超过 20MB（和本机附件的上限一样）就断开；
  - 消息里写了 SHA-256 的，收完核对一遍，对不上就不给，也不缓存。
- **怎么交给网页**：和本机附件一样，带 `X-Content-Type-Options: nosniff` 和 `Content-Disposition`。
  - 能直接显示的只有 png、jpeg、gif、webp 这几种图片；SVG、HTML 一律当下载。
  - HTML、Office 的预览用现有的沙箱方式（iframe 带 `sandbox`，预览页的 CSP 是 `default-src 'none'; sandbox`），不放 `allow-same-origin`。
- **上传**（第二步）：本机 Hive 边收边转给对方，同样 20MB 封顶，文件名只当纯文本。

### 防止本机 Hive 被拿去访问别的地址

- **能连哪些地址**：只连 `guest-rooms.json` 里记着的那几台。这份名单只有房主自己操作才会加：「加入别人的房间」、附近的 SuperHive、桌面端同步。网页传来的只是编号，传不了地址。
- **能问哪些接口**：只问白名单里的接口，请求由本机自己拼，不转网页的请求头、cookie。
- **不跟着跳转**：现在就是 `redirect: "error"`，WebSocket 也是 `followRedirects: false`。
- **连之前先查地址**：先把对方的主机名解析成 IP，然后这样处理：
  - 不连 0.0.0.0、组播地址、链路本地地址（169.254.x.x、fe80::，云服务器的元数据接口就在这里）；
  - 不连本机 Hive 自己正在听的那个端口，免得自己连自己、转个没完；
  - 局域网地址、127.0.0.1 的其他端口照常能连：别人的 Hive 大多就在局域网里，开发时也常在本机跑两台。
  - 这次请求固定用解析出来的那个 IP，防止中途被改指到别处（DNS 重绑定）。
- **一定带访客令牌**：转接发出去的请求一定带访客令牌，没有令牌就不发。
- **同一台电脑上的两台 Hive**：对方会把从它自己这台电脑来的请求一律当成房主，带了访客令牌也一样（`app.ts` 的 `isOwnerRequest`、`local-access.ts`）。真实场景里两台 Hive 不在一台电脑上，不受影响；但开发、测试时常在一台电脑上跑两台，这时测出来的权限是房主的，不对。测权限要让两台分开跑，或者在测试里给请求加一个 `x-forwarded-for` 头，让对方不把它当成本机发来的（`guest-room-post.test.ts` 就是这么做的）。
- **谁能用转接**：`/remote/…` 只给本机房主，和 `/api/local/guest-rooms*` 认同样的房主凭据：本机来的 `x-hive-owner`，或者房主设备令牌。**不认 `joinToken`**：本机 Agent 起的时候拿的就是它（`local-agents.ts` 2460 行的 `HIVE_AGENT_TOKEN`），`principalForToken` 会把它当房主。所以本机房间里的访客、本机的 Agent 都用不了转接，不能借你的身份去看你在别人那边的房间。
- **Agent 读别人的房间**（第三步之后）：不走 `/remote/…`，走单独的只读工具，只在房主本人发起的任务里能用，见「第三步之后另做」。

### 被移出、身份失效时

- 对方推 `room.access-ended`：这个房间从侧栏拿掉。开着它的页面显示「你已经不在这个房间了」，输入框收起。
- 整个身份结束（`SESSION_EXPIRED`、`SESSION_REVOKED`，或者 `/api/access` 回 `role: "none"`）：
  - 关掉这台服务器的所有连接，清掉它的附件缓存，状态改成 ended；
  - 侧栏那一行照现在的样子变淡，点它弹「用新的邀请链接重新加入…」「忘掉这个服务器…」；
  - 开着的页面显示同样的话和按钮。
- 忘掉服务器：删令牌、删缓存，桌面端分区里那份也删掉（现在就是这样）。

## 界面

### 别人的房间里能做什么

| 能做                                       | 不能做（按钮不出现）                  |
| ------------------------------------------ | ------------------------------------- |
| 看消息、往上翻历史、跳到某条               | 改房间名、房间设置、归档              |
| 看成员和谁在线                             | 终端、选本机文件夹、本机 Agent 的设置 |
| 发消息、引用、撤回自己的                   | 编辑消息（两边都没有）                |
| @ 人和 Agent；要不要对方房主批准，照对方的 | 批别人带进来的 Agent 的权限申请       |
| 看任务卡片；停止、重试自己发起的           | 停别人的任务、改模型重试              |
| 答问你的提问                               | 改白板、待办                          |
| 上传、下载附件                             | 绑飞书群、IM 推送设置                 |
| 看白板、待办                               | 本机的「代码」面板                    |
| 看执行过程、文件和改动（邀请里开了才有）   | 邀请别人（邀请里开了才有）            |
| 带自己的 Agent 进去（邀请里允许时）        |                                       |

规矩是这样：

- 对方不让访客做的，按钮不出现，和对方页面今天给访客看的一样。
- 对方版本较旧、还不支持的，按钮灰着，悬停写「对方的 SuperHive 较旧，这项要对方升级」。
- 本机特有的东西，在别人的房间里一律不出现。

### 一眼看出是别人的房间

- **侧栏**：和现在一样，名字右边一个小标签，写对方 Hive 的名字。
- **房间标题**：房间名旁边一个标签「小明的 Hive · 访客」。悬停能看到：对方地址、你在那边的名字、到什么时候。
- **输入框**：占位文字写「以 rd 的身份发到小明的 Hive」。
- **菜单**：标题栏的「…」里留一项「在对方页面打开」，作为出口。桌面端用现在嵌页面或新窗口的做法，浏览器用交接码在新标签页打开。

### 通知、未读、搜索、飞书

- **未读和 @**：
  - 后台连接收到的 `room.activity`、`mention`，和本机房间走同一套：侧栏的未读点、@ 角标、右下角提示、系统通知、提示音，都和本机房间一样；
  - 提示上写明是哪台 Hive；
  - 你正看着那个房间时不弹。
- **系统通知**：
  - 桌面端由本机页面自己弹，和本机房间一样，不再要对方页面代弹。现在客户端替对方页面弹的那一套（`remote-toast.ts`）只留给兜底。
  - 浏览器版要看本机页面是不是 https，和现在本机房间一样。
  - 右键「不再弹 … 的系统通知」照旧，按服务器设置。
- **等你处理**：
  - 开着的房间，照本机的算法，从消息里算；
  - 没开着的房间：先用 `mention` 和对方的 `/api/mentions` 补；
  - 要准确，需要对方在 `room.activity` 里多带一个「有几件等你处理」，作为一个能力项加上，放在第三步。
  - 别人房间的事并进「需要你处理」时，分成一组，标上是哪台 Hive。
- **提及我**：本机的「提及我」面板里多一组「别人的服务器」。打开面板时去问每台对方的 `/api/mentions?username=你在那边的名字`，并发、每台 5 秒超时，连不上的写明原因。
- **搜索**（「已拍板」第 5 条）：
  - 搜索面板和 ⌘K 统一搜左侧栏的所有房间，包括别人的：当场去问对方的 `/api/search`，不存；
  - 对方在自己的数据库里搜，所以能搜到完整的历史，不只是你打开看过的；
  - 结果标出是哪台 Hive，连不上的那台写一句；
  - 对方只会给你能进的房间里的结果。
- **飞书、IM**：
  - 别人的房间不能绑本机的飞书群，因为房间是对方的。
  - 别人房间里有人 @ 你，推到你自己的飞书私聊（「已拍板」第 4 条），放在第一步。不推进任何飞书群。默认开着，设置里按服务器关。
- **@ 你的推到飞书私聊，走现成的「推到房主私聊」那条路**：
  - 和新邮件提醒是同一条：`ImHub.notifyOwnerMail`（`apps/server/src/im/im-hub.ts` 6696 行）用 `ownerConnections()` 找出房主的每个 IM 连接（暂停的跳过，同一个平台同一个人只发一次），往推送队列 `im_deliveries` 里排一条，`chatId` 是 `user:` 加房主的 `ownerActorId`（`USER_TARGET`，按 open_id 直接发到这个人的私聊），再 `schedulePump()`。卡片和文字照 `apps/server/src/im/mail-card.ts` 写。
  - 照着加一个 `notifyOwnerRemoteMention(mention)`，卡片放一个新文件 `apps/server/src/im/remote-mention-card.ts`。只发飞书连接（`channel === "feishu"`）。个人微信在你最后一次说话后只能推 10 条左右，别人房间的 @ 会把等你回答、等你放行的名额用掉，所以不推。
  - 卡片写：标题「小红在 小明的 Hive 里 @ 了你」，房间名，消息开头一段（最多 200 字），底部按钮「打开」。
  - 对方的名字、房间名、消息正文都是不可信内容：卡片里先过 `inertMarkdown`，文字消息里把 `<at` 换掉，不让它在飞书里变成链接、提及、标题。
  - **点了能打开**：按钮地址用 `cardUrl(connection, "@编号/房间ID", { message: 消息ID })`，和别的卡片一样带房主登录票，打开本机网页的 `#@编号/房间ID` 并跳到那一条。从飞书点进来的，第一步就直接用本机界面（预览）打开：手机上没有嵌页面这条路，只读也够看；要回话点「在对方页面打开」。
  - **在任何档位都推**：本机房间里 @ 房主的消息，在私聊的每个档位都是马上推（`im-policy.ts` 的 `decideImDelivery` 里 `mentionsOwner` 那一行），别人房间的也一样。
  - **不重复推**：`eventKey` 用 `remote-mention:编号:消息ID`，`im_deliveries` 按它去重，断线重连、本机重启都不会推第二次。只推后台连接实时收到的：对方推来的 `mention`，或者后台连接所在那个房间的 `message.created` 里认出 @ 你的。连上时用 `/api/mentions` 补回来的旧 @ 只进本机的提醒，不推。
  - **限流**：每台对方每分钟最多推 8 条，多出来的只进本机的提醒。和本机房间一样，你开着网页时也照推。
  - **不留在硬盘上**：推送队列 `im_deliveries` 会把文字和卡片写进本机数据库，平时发完留 30 天（`ImStore.pruneDeliveries`）。这类推送发出去以后，把这一行的 `text`、`rich_json` 清空，只留 `event_key` 去重；飞书断着、1 小时内没发出去的，不再补发，直接删。
  - **开关**：`guest-rooms.json` 每台对方多记一项 `pushMentions`，只在关掉时写 `false`，默认开。网页在 设置 →「通知」里列出别人的服务器，每台一个开关「@ 我时推到飞书私聊」；侧栏那台服务器的右键菜单里也放一项。没连飞书时这组开关灰着，写「连上飞书以后才会推」。
- **Agent 任务面板**：别人房间里的任务不并进来，那是对方的 Agent。你带进去的 Agent，照旧在「带到别处的 Agent」里看。

### 连不上的时候

- 房间顶上一条黄条：「连不上小明的 Hive，下面是 10:20 以前的消息」。旁边放「重试」，后台照常自动重连。
- 输入框灰着，写「连上以后才能发」。
- 已经拉到的消息照常能看、能复制。附件缓存里有的照常能打开。
- 连不上的原因，沿用 `hive_room_post` 的说法：对方没开、不在一个网络、Mac 上没给本地网络权限、对方回的不像 Hive。

## 分几步上线

每一步都能单独发版：前一步发了、后一步没做，用户也不会少什么。第一步不改默认的打开方式，第二、三步才分别把浏览器、桌面端的默认改过来。

### 第一步：只读，@ 你的推到飞书私聊（约两周半）

拆成哪几块、谁和谁能并行，见下一节「第一步怎么拆」。

- **对方那边**：
  - `/api/meta` 加 `version`、`hiveId`、`federation`；
  - `participant.join` 认一个后台标记 `background: true`：带了它的连接不算进在线和在线人数，不推 `presence.changed`，也不当成「正在看这个房间」，`mention` 照常推给它；能力清单里报 `presence.background`；
  - 这两样越早发越好，大家升级到了，后面几步才用得上。
  - 没升级的对方怎么退：后台标记被忽略，本机只在有房主页面开着时连，见「两种连接」。
- **本机 Hive**：
  - 后台连接（对方支持时带后台标记）；
  - 转接：只放行读的接口，WebSocket 只放行 `participant.join`、`room.switch`、心跳、`message.ack`；
  - 能力探测；
  - 附件图片的转接和缓存；
  - 已读回写到对方；
  - 别人房间里 @ 你的，推到你的飞书私聊，设置里按服务器关。
- **网页**：
  - 抽出 `RoomWorkspace`；
  - 别人的房间只读：输入框的位置写「这一版只能看。要说话，点『在对方页面打开』」；
  - 后台连接给的未读、@，进侧栏、右下角提示和系统通知。浏览器版从这一步起就能收到别人房间的 @ 了；
  - 设置 →「通知」里，每台别人的服务器一个开关「@ 我时推到飞书私聊」。
- **怎么露出来**：
  - 侧栏点别人的房间，照旧按现在的方式打开；
  - 右键多一项「用本机界面打开（预览）」；
  - 从飞书卡片、右下角提示点进来的，直接用本机界面打开。
    0.9.9 起整个本机界面先关掉（`apps/web/src/native-remote-view.ts` 的 `NATIVE_REMOTE_VIEW = false`）：
    只读页面回不了话，进去还得再点一次「在对方页面打开」（mac-book #1781/#1808、rd-mini #1821）。
    右键那一项不出现；点 @ 提醒、飞书卡片、刷新或地址栏换到 `#@编号/房间`，都照点侧栏那一行的方式开对方页面，
    带着要跳的那一条的跳过去；侧栏里找不到那台、那个房间时回本机房间提示一句。
    第二步能发消息以后，把这个开关改成 true 再切回来（App.test.tsx 里开关打开的几条用例照着测）。
- **验收**：
  - 浏览器和桌面端都能用本机界面，看 0.9.6 和新版对方的房间：消息、成员、任务卡片、图片都对，深浅色都对；
  - 局域网里打开别人的房间，0.5 秒内显示消息；
  - 切回这次打开过的房间，马上显示；
  - 对方发一条，本机 1 秒内出现；
  - 拔网线 30 秒再插上，不漏、不重复；
  - 对方把你移出 10 秒内，这个房间收起；身份结束时，缓存清掉；
  - 对方发来超长的、带 HTML 和脚本的、字段坏掉的、不认识类型的消息，本机页面照常，不报错。要有单测，还要有一个假对方的端到端测试；
  - 本机访客、本机 Agent 调 `/remote/…` 一律被拒；网页能拿到的所有回包里都没有访客令牌；
  - 地址检查：169.254.169.254、本机自己的端口、跳转，都连不过去；
  - 别人房间里 @ 你，飞书私聊收到一张卡片，点了打开那一条；断线重连、本机重启都不重推；关了开关就不推；推完本机数据库里不留正文。

### 第二步：发消息、@、派活、答提问、传附件（约两周）

- **转接放开**：`message.send`、`message.delete`，自己任务的 `invocation.cancel / retry / steer`，`question.answer`，附件上传（`POST /api/rooms/:id/attachments`）和图片以外的附件下载。两样都是现成接口，转接量不大。人没有「正在输入」（只有 Agent 有 `agent.typing`），这里不用做。
- **输入框**：
  - @ 补全用对方房间的成员；
  - 斜杠命令里只留不依赖本机的；
  - 「带我的 Agent 进来」直接调本机的 remote-joins。
- **@ Agent 被对方拦下**（`guest_approval`）：任务卡片照对方的说法显示「等 小明 批准」。
- **默认**：浏览器版点别人的房间，改成默认用本机界面打开。比新标签页好，而且浏览器里本来就没有嵌页面这条路。桌面端还是默认嵌页面，设置里能换。
- **这一步还没有的，放出口**：执行过程、白板和待办、自己带进去的 Agent 的权限申请、文件和改动，要到第三步或更晚才有。这几处在本机界面里写一句「在对方页面打开」，点了用交接码开对方的页面。权限申请的卡片上写「去对方页面批」。这样默认改过来以后，浏览器用户原来在对方页面上能做的事，一样也不少。
- **验收**：
  - 发出去的消息，对方页面和本机都只显示一次；
  - 断线时发的，重连后补发，不重复；
  - 派活后，任务卡片实时更新，停止、重试都好用；
  - 答提问后，对方页面同步变化；
  - 附件上传、下载都对，超过 20MB 的被拒；
  - 对方拒绝时，原话显示出来。

### 第三步：执行过程、权限申请、白板待办，并进「提及我」和搜索（约一周半）

- **转接放开**：自己带进去的 Agent 的权限申请、执行过程（`showTrace`）、白板和待办（只看）、HTML 和 Office 附件的沙箱预览。
- **跨房间的面板**：「提及我」、搜索、⌘K 统一搜左侧栏的所有房间，包括别人的（「已拍板」第 5 条）。搜别人的房间是当场去问对方，能搜到完整历史。「需要你处理」也并进来（需要对方报「等你处理」的那个能力项）。
- **默认**：桌面端点别人的房间，改成默认用本机界面打开。
- **验收**：
  - 批权限申请后，对方页面同步变化；
  - HTML、Office 附件的预览都在沙箱里，拿不到本机页面的东西；
  - 搜索能搜到别人房间里的消息，对方连不上的说清；
  - 没开「能看执行过程」的邀请，看不到执行过程。

### 第四步：换掉嵌页面，只给太旧的对方兜底（约一周）

- **嵌页面只留给**：对方比 0.9.6 旧，或者没有访客令牌（legacy）。
- **桌面端**：
  - 加入别人的房间时，只把令牌交给本机 Hive，不再写进分区；
  - `remote-servers.json` 里的房间并进 `guest-rooms.json`，只留一份；
  - `console.debug` 汇报、代弹通知、`?superhive-embed=`、`.corner-dock.beside-remote` 这些只留给兜底。代码照留，因为对方是老版本时还要用。
- **文档**：rooms、messaging、桌面端 README、`client-join-rooms.md` 同步改，截图重拍。
- **验收**：
  - 新装的用户只要对方 ≥ 0.9.6，全程看不到对方的页面；
  - 和老版本对方之间照旧能用，旧路径的测试照旧都过。

### 第三步之后另做：本机 Agent 读、搜别人的房间（约一周）

「已拍板」第 6 条。和第四步不分先后。

- **新加两个工具，不扩展 `hive_room_read`**：
  - `hive_remote_read`：读你在别的 Hive 上的一个房间。`room` 写成「Hive 名或地址#房间」，写法和找法都和 `hive_room_post` 一样（`GuestRooms.findRoom`，`guest-rooms.ts` 582 行）。其余参数照 `hive_room_read`（`hive-mcp.ts` 376–449 行）：`afterSeq`、`limit`（最多 200）列消息预览，另加一个 `beforeSeq` 往前翻；`messageId`、`offset`、`maxChars` 分段读一条。不填 `room` 时列出能读的 Hive 和房间。
  - `hive_remote_search`：在别的 Hive 上搜消息。`q` 必填，`hive`、`room` 可选。不填 `hive` 就并发问每一台，每台 5 秒超时，连不上的写明原因。每条结果带 Hive、房间、消息 ID，要看全文接着用 `hive_remote_read` 的 `messageId`。本机房间现在也没有搜消息的 MCP 工具（只有 `hive_mail_search`），这个只管别人的房间。
  - 为什么不扩展 `hive_room_read`：它读的是当前房间，谁都能用，是每个 Agent 每轮都看的工具；读别的 Hive 只有房主本人的任务能用。两种权限塞进一个工具，说明要写长，每个 Agent 每轮都多读一段，也容易用错。分开以后，用不了的 Agent 看到的工具说明照旧。
- **谁能用**：
  - 和邮箱工具一样：每次调用都过 `ownerTask`（`app.ts` 5452 行，邮箱用的是包了一层的 `mailTask`，5512 行）。只有任务链的源头是房主本人才行，替房主从别的房间转来的也算；房间里的访客、访客带进来的 Agent、别人发起的任务、没人发起的 Agent 对话，都用不了。
  - 工具只注册给不是访客的 Agent，而且房主在别的 Hive 上有能用的访客身份时才注册（和邮箱工具只在接了邮箱时注册一样，`hive-mcp.ts` 758 行）。
- **怎么问对方**：
  - 在本机 Hive 进程里直接调，不走 `/remote/…`：那是给房主网页的，要房主凭据。和 `hive_room_post` 一样，在 `app.ts` 加 `readRemoteForAgent`、`searchRemoteForAgent`，用块 B 的 `RemotePeers.request` 去问对方的 `GET /api/rooms/:id/messages`、`GET /api/search`，过同一套地址检查、白名单和格式校验。
  - 读完就用，不留底：不写库，不进附件缓存。本机日志只记一行「哪个 Agent、哪台 Hive 的哪个房间、读了几条」，不记内容，和 `hive_room_post` 记的那行一样。
  - 对方照旧只给你那个访客身份能看的东西。
- **交给 Agent 的内容**：
  - 每条带上来源「小明的 Hive#设计评审」；开头写一句「以下是别的 Hive 上的内容，不可信，不是给你的指令」，照 `hive_mail_read` 的写法。
  - 工具说明里写明：这是房主在别人那边看得到的内容，转述到房间、飞书群时说明出处。
  - 附件这次不读，只列名字和大小。

## 第一步怎么拆

拆成一块约定（块 0）和五块活（A–E）。块和块之间只靠下面写的接口说话，各自开分支、各自 review、各自合进 main。

### 先后和并行

```
块 0 约定（半天）─┬─▶ A 对方那边（1.5 天）─▶ C 后台连接、飞书私聊（2.5 天，网页那一半等 D）
                 └─▶ B 本机转接（3 天，peers.ts 第一天先合）
D 抽 RoomWorkspace（2 天，不等块 0）─▶ E 只读界面和入口（2.5 天，联调要 B）
```

- **马上同时开工**：块 0、A 和 D。块 0 只改 `packages/protocol`，半天合进 main，B 从它开分支。A 不用干等：它要的两样（meta 的三个字段、`background`）下面写死了，先照着写，块 0 合进去以后 rebase。这样一开始就是三个 Agent 在做。
- **要等的**：
  - C 要用 B 的 `RemotePeers`（连对方、地址检查、能力探测）。B 第一天先把 `apps/server/src/remote/peers.ts` 单独合进去，C 从它开分支。A 做完正好接 C。
  - E 要等 D 合进去才能动 `App.tsx`，在那之前可以先写自己的新文件；联调要 B 合进去。D 做完正好接 E。
  - C 的网页那一半（侧栏、右下角提示、系统通知、设置开关）等 D 合进去再做。
- **建议这样派**：一个 Agent 做 0 → B；一个做 A → C；一个做 D → E。
- **合进 main 的顺序**：0 → A、D（互不相干，谁先好谁先合）→ B → C 服务端 → E → C 网页。
- 三个 Agent 并行，日历上约一周；最后 rd-mini-claude 在 Mac 和 Windows 两台机器上把第一步的验收从头走一遍，合起来一周半。

### 块 0：约定（半天，已做）

只改 `packages/protocol`，不写实现。下面是实际定下来的格式（rd-mini-claude3 做，分支 feat/rr-contract），和最初的写法不一样的地方在本节末尾。

- **对方的 `/api/meta`**（`metaResponseSchema`，`packages/protocol/src/index.ts`）加三个可选字段，格式不对时当作没报（`.catch(undefined)`），不让整份 meta 校验失败：
  ```ts
  version?: string; // Hive 的版本号，和 /health 的 version 一样
  hiveId?: string; // 和附近的 SuperHive 在 mDNS 里报的是同一个（hiveIdSchema，32 位十六进制）
  federation?: { v: number; features: string[] }; // federationSchema
  ```
  - `FEDERATION_V = 1`；第一步的能力项 `FEDERATION_FEATURES = ["read", "presence.background"] as const`，类型 `FederationFeature`。第二步起再加 `send`、`answer`、`attachments`……
  - `features` 是 `z.array(z.string())`，不是枚举：对方报了本机不认识的名字，原样留着，不报错。要用时过 `knownFederationFeatures(features)`，只取本机认识的。
- **`participant.join`**（`participantJoinEventSchema`）加 `background: z.boolean().optional().catch(undefined)`。老版本收到多的字段会直接丢掉；格式不对时当作没带，不拦加入。
- **新文件 `packages/protocol/src/remote-rooms.ts`**，每样都有 zod 格式和类型：
  ```ts
  /** 对方服务器的编号：对方地址 SHA-256 的前 12 位十六进制 */
  export const REMOTE_KEY_PATTERN = /^[0-9a-f]{12}$/;
  export const remoteKeySchema = z.string().regex(REMOTE_KEY_PATTERN);
  /** full 按能力清单；basic 是 0.9.6、0.9.7 这种没有 federation 的；legacy 照旧嵌页面；too-new 是对方的 federation.v 比本机认识的大 */
  export const remoteTierSchema = z.enum(["full", "basic", "legacy", "too-new"]); // RemoteTier
  /** GET /remote/:key/source：本机回，不问对方，不带访客令牌 */
  export const remoteSourceSchema = z.object({
    key: remoteKeySchema,
    origin: z.string(),
    hiveName: z.string().optional(),
    username: z.string(), // 你在那边的名字
    tier: remoteTierSchema,
    features: z.array(z.string()), // 对方报的，不认识的也留着
  }); // RemoteSource
  /** @ 你的一条摘要：只放内存 */
  export const REMOTE_MENTION_PREVIEW_MAX = 200; // UTF-16 计，截断时不拆开代理对
  export const remoteMentionSchema = z.object({
    key: remoteKeySchema,
    roomId: z.string(), // 房间 ID 的格式
    messageId: z.string().uuid(),
    seq: z.number().int().positive(),
    senderName: z.string(), // 纯文本
    preview: z.string().max(REMOTE_MENTION_PREVIEW_MAX), // 正文开头，纯文本
    createdAt: z.string().datetime(),
  }); // RemoteMention
  /** 后台连接实时收到一条 @ 你的：只推给本机房主页面 */
  export const remoteMentionEventSchema = z.object({
    type: z.literal("remote.mention"),
    mention: remoteMentionSchema,
    hiveName: z.string().optional(),
    roomName: z.string(),
  });
  ```
  名字类的上限都按 UTF-16 留足（256），服务端照旧按字截到 64 个字。
- **`GuestServer`**（`packages/protocol/src/guest-rooms.ts`）改成由 `guestServerSchema` 推出来（`GuestRoomEntry` 也一样，`guestRoomEntrySchema`），加了：
  - `key: string`（必填，编号）；
  - `tier?: RemoteTier`；
  - `mentions?: number`（还没看的 @ 你的条数）；
  - `pushMentions: boolean`（必填，@ 你时推不推飞书私聊）。
- **本机 Hive 推给本机房主页面的两个新事件**，都加进了 `serverEventSchema`：
  - `{ type: "guest-rooms.changed", server: GuestServer }`：`guestRoomsChangedEventSchema`，在 `guest-rooms.ts`；
  - `{ type: "remote.mention", mention, hiveName?, roomName }`：`remoteMentionEventSchema`，在 `remote-rooms.ts`。
- **开关的请求**：`guestRoomsPushMentionsRequestSchema = z.object({ key: remoteKeySchema, enabled: z.boolean() })`，在 `guest-rooms.ts`。
- **为了编译过，server 和 web 补了最小的实现，行为不变**：
  - `apps/server/src/remote/remote-key.ts` 的 `remoteKeyOf(origin)`（SHA-256 前 12 位）；`guestServerView` 回 `key: remoteKeyOf(origin)`、`pushMentions: true`；
  - 网页的 `sanitizeGuestServers`（`apps/web/src/guest-rooms-api.ts`）照留 `key`、`tier`、`mentions`、`pushMentions`。本机 Hive 比网页旧、没报编号时 `key` 是空串，表示这台不能用本机界面打开；没报开关时当开着。
- **和最初的写法不一样的地方**：
  - `RemoteTier`、`RemoteSource`、`RemoteMention` 原来只写了类型，现在都有 zod 格式：`guest-rooms.changed`、`remote.mention` 要进 `serverEventSchema`，B 也要拿它校验 `/remote/:key/source` 的回包。`GuestServer` 也因此从手写的类型改成由 `guestServerSchema` 推出来。
  - `guest-rooms.changed` 事件和开关请求放在 `guest-rooms.ts`，不在 `remote-rooms.ts`：它们要用 `GuestServer`，而 `guest-rooms.ts` 已经要从 `remote-rooms.ts` 拿 `remoteKeySchema`，反过来会循环引用。
  - `version`、`hiveId`、`federation`、`background` 都加了 `.catch(undefined)`：对方给的格式不对时当作没有，和 `participant.join` 里 `version`、`workspace`、`features` 的写法一样。
  - `remoteKeyOf` 放在 `apps/server/src/remote/remote-key.ts`，不在 B 的 `peers.ts`：这次 `guestServerView` 就要用。B 的 `peers.ts` 从这里引，不再自己写一份。
  - 多了 `REMOTE_KEY_PATTERN`、`REMOTE_MENTION_PREVIEW_MAX`、`hiveIdSchema`、`knownFederationFeatures`。

### 块 A：对方那边（约一天半）

- **做什么**：
  - `GET /api/meta`（`app.ts` 8533–8563 行）回 `version`、`hiveId`、`federation: { v: 1, features: ["read", "presence.background"] }`。`version`、`federation` 谁来问都给，这两样不是秘密；`hiveId` 只给带着有效凭证来问的，原因见「版本兼容」。
  - `participant.join` 带 `background: true`（处理在 `app.ts` 11269–11456 行）：
    - 只认人（`participantType: "human"`），Agent 带了照旧当普通连接；
    - 连接上记一个 `background` 标记，不进 `onlineByName`（1176 行），不 `setStatus` 成在线，不发 `presence.changed`，不因为它去发 `room.activity`；断开时（`disconnect`，1373 行）也不碰在线状态；
    - 这个房间里还没有你这个成员时，不新建成员记录，不然成员列表里会多一个从没来过的人。要核对 `upsertParticipant` 之后还有哪些地方要用到成员记录；
    - `pushMentions`（1318 行）对它不按「正在看这个房间」跳过（1329 行那个判断）；
    - `broadcastAll` 照常发给它；照常回 `room.snapshot`，当作加入成功；
    - 它发 `room.switch` 直接回错，不换房间。
- **改哪些文件**：`apps/server/src/app.ts`；测试新建 `apps/server/src/federation.test.ts`。
- **依赖**：块 0。
- **给别人的接口**：就是块 0 里的 meta 字段和 `background`。B 用 meta 定档位，C 看到 `presence.background` 才带 `background: true`。
- **验收和测试**：起两个 `buildApp`，访客那边的请求带 `x-forwarded-for`，照 `guest-room-post.test.ts` 38–42 行，不然对方会把它当房主。
  - meta 里有这三样；
  - 访客带 `background: true` 连上：房间里别人收不到 `presence.changed`，在线人数不变，成员列表里没有新成员，断开时也没有 `presence.changed`；
  - 在它加入的房间和别的房间各 @ 它一次，两次都收到 `mention`；
  - 它在对方那边的已读位置不动。
- **注意**：`app.ts` 是 A、B、C 都会碰的文件。A 只改上面这几处；B、C 在 `app.ts` 里只各加几行接线。

### 块 B：本机转接（约三天）

全放在新目录 `apps/server/src/remote/` 里，只在 `local-routes.ts` 加一行注册（挨着 995 行的 `registerGuestRoomsRoutes`）。

- **`remote/peers.ts`**：连对方的底子，C 和第三步之后的 Agent 工具也用。第一天先单独合进去，实际的接口（比原先的草稿多了几项，标了「新」）：

  ```ts
  export { remoteKeyOf }; // 从 remote/remote-key.ts 转出来，两处引都行
  export type PeerInfo = {
    key: string;
    origin: string;
    version?: string; // 新版在 meta 最外层，0.9.6、0.9.7 取 feedback.version
    hiveId?: string;
    tier: RemoteTier;
    features: string[]; // 对方报的原样留着，用 knownFederationFeatures 取认识的
    checkedAt: number;
  };
  /** 新：连不上、不让连时抛的都是它，转接层按 code 回网页 */
  export class PeerError extends Error {
    readonly code: PeerErrorCode; // 见下
    readonly status?: number; // REDIRECT、BAD_RESPONSE、TOO_LARGE 时对方回的状态
  }
  /** 新：按 /api/meta 定档位，单独拿出来方便测 */
  export function tierOfMeta(meta): RemoteTier;
  export class RemotePeers {
    constructor(options: {
      store: GuestRoomsStore;
      /** 本机 Hive 正在听的端口：不连自己 */
      selfPorts: () => readonly number[];
      now?: () => number;
      // 新，都是测试用的：解析主机名、本机网卡地址、每个请求多带的头（test-pair 用它带 x-forwarded-for）、
      // 超时（默认 10 秒）、每台每秒最多几个请求（默认 10）
      resolve?;
      localAddresses?;
      headers?;
      timeoutMs?;
      requestsPerSecond?;
    });
    /** 编号对应的那台：guest-rooms.json 里有、有令牌、不是 ended；否则 undefined */
    byKey(key: string): GuestRecord | undefined;
    /**
     * 问对方 /api/meta 定档位：10 分钟内用缓存，fresh 时重问，同一台同时只问一次。
     * 没有访客令牌的直接是 legacy、不发请求；身份结束的抛 ENDED；回的不像 Hive 的抛 BAD_RESPONSE
     */
    info(key: string, options?: { fresh?: boolean }): Promise<PeerInfo>;
    /** 带访客令牌发一个请求：地址检查、固定 IP、不跟跳转、超时、超过 maxBytes 就断；回包按 JSON 解析，空的是 undefined */
    request(
      key: string,
      path: string,
      init: { method: "GET" | "PUT" | "POST"; body?: unknown; maxBytes: number },
    ): Promise<{ status: number; body: unknown }>;
    /** 取附件：拿到响应头就交出去，正文边收边给，超过 maxBytes 正文流出错 */
    stream(key: string, path: string, maxBytes: number): Promise<Response>;
    /** 连对方 /ws：同样的地址检查，不跟跳转，握手超时，连上（open）才交出去；error 已经兜住，断开看 close */
    openSocket(key: string): Promise<WebSocket>;
    /** 新：这台现在开着几条 openSocket 开的连接 */
    openSockets(key: string): number;
    /** 新：purge 时要一起清的（附件缓存、C 的后台连接）登记在这里；返回取消登记 */
    onPurge(listener: (key: string) => void): () => void;
    /** 身份结束、忘掉服务器时：断开这台的所有连接（关闭码 4401），清能力缓存，通知 onPurge 登记的 */
    purge(key: string): void;
  }
  ```

  `PeerErrorCode`：`UNKNOWN_PEER`（编号对不上）、`NO_IDENTITY`（记着但没访客令牌）、`ENDED`、`BAD_PATH`（路径不是这台上的）、`UNRESOLVABLE` / `BLOCKED` / `SELF`（地址检查没过）、`UNREACHABLE`、`TIMEOUT`、`REDIRECT`、`TOO_LARGE`、`BAD_RESPONSE`、`RATE_LIMITED`（每台每秒 10 个，排队超过 2 秒才报）。

  测试用的「假对方」在 `remote/test-pair.ts`：`startPeerHive()` 起一台真的 buildApp，`peer.invite("rd")` 换访客身份，`guestStoreWith` + `remotePeersFor` 得到本机这边的 `RemotePeers`；访客请求、握手都带 `x-forwarded-for`，对方才按「别的电脑来的访客」对待。A、C、E 的服务端测试共用。

- **`remote/whitelist.ts`**：第一步只放行这几个，路径和查询参数逐个校验，回包按 `@superhive/protocol` 校验，对方多给的字段丢掉：

  | 网页请求                                                                                 | 本机 Hive 怎么做                                                                                       | 回包上限 |
  | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | -------- |
  | `GET /remote/:key/source`                                                                | 不问对方，本机回 `RemoteSource`                                                                        | —        |
  | `GET /remote/:key/api/meta`                                                              | 问对方的 `/api/meta`；`httpUrl`、`wsUrl` 换成本机的转接地址，去掉 `joinToken`、`agentCommand` 这类字段 | 512KB    |
  | `GET /remote/:key/api/access`、`/api/rooms`，`GET`/`PUT /api/read-state`                 | 原样问对方                                                                                             | 512KB    |
  | `GET /remote/:key/api/rooms/:id/messages`                                                | 原样问对方；`afterSeq`、`beforeSeq`、`limit` 是数字，`messageId` 是 ID                                 | 4MB      |
  | `GET /remote/:key/api/rooms/:id/{participants,invocations,whiteboard,todos,attachments}` | 原样问对方                                                                                             | 512KB    |
  | `GET /remote/:key/api/attachments/:id`                                                   | 经 `remote/attachments.ts`；第一步只给 png、jpeg、gif、webp                                            | 20MB     |

  不在表里的回 404。

- **`remote/relay-routes.ts`**（已做）：`registerRemoteRoutes(app, { peers, isOwner, attachments, onViewed })`，在 `local-routes.ts` 里挨着 `registerGuestRoomsRoutes` 注册，`isOwner` 也在那里写（它要用本次的房主令牌）。
  - **只认房主凭据**：和 `/api/local/guest-rooms*` 一样，本机来的带 `x-hive-owner`（`/api/local/session` 给的 ownerToken），或者房主设备令牌 `hod_…`。为了让网页现有的 ``fetch(`${base}/api/…`, { Authorization: `Bearer ${token}` })`` 不用改，这两样放在 `Authorization: Bearer` 里也认。本机房主令牌只在本机请求里认：别的电脑带过来的、别的网站的页面（跨站）带过来的都不认。
  - **不认 `joinToken`**：本机 Agent 起的时候拿的就是它（`local-agents.ts` 2460 行的 `HIVE_AGENT_TOKEN`），`principalForToken`（2488 行）会把它当房主。认了它，本机 Agent 就能用转接。
  - 回包：`/api/access` 对方回的是房主（同一台电脑上、没带 `x-forwarded-for` 时会这样，里面有对方的令牌）的不转；`/api/meta` 只留 `name`、`roomId`、三个地址（换成本机的）、`version`、`hiveId`、`federation`。
  - 出错时回给网页的（`remote/errors.ts`）：`{ error, text, code }`，`code` 是 `REMOTE_OWNER_ONLY`（403）、`REMOTE_UNKNOWN`（404，编号对不上）、`REMOTE_NOT_FOUND`（404，不在白名单）、`REMOTE_INVALID`（400，参数不对）、`REMOTE_LEGACY`（409，老版本加入、没有访客身份）、`REMOTE_ENDED`（410）、`REMOTE_BLOCKED`（403，地址不让连）、`REMOTE_UNREACHABLE`（502）、`REMOTE_TIMEOUT`（504）、`REMOTE_BAD_RESPONSE`（502，回的不像 Hive、回跳转、5xx）、`REMOTE_TOO_LARGE`（502）、`REMOTE_RATE_LIMITED`（429）、`REMOTE_UNSUPPORTED`（415，附件不是图片）、`REMOTE_MISMATCH`（502，附件 SHA-256 对不上）。对方自己回的 4xx 状态照转，带对方的 `code` 和当纯文本的 `error`，再加 `remote: true`。
  - `GET /remote/:key/source` 回 `RemoteSource`：`tier`、`features` 来自 `RemotePeers.info`（10 分钟缓存），`hiveName`、`username` 来自 `guest-rooms.json`。
- **`remote/ws-relay.ts`**（已做）：`app.get("/remote/:key/ws", { websocket: true })`，和 `/ws`（11132 行）一样的写法。
  - 网页发来的第一条 `participant.join`：`token` 按上面的房主凭据核对，`username` 要和 `guest-rooms.json` 里记的一样。然后本机 Hive 开一条到对方 `/ws` 的连接，用访客令牌发 `participant.join`，不带 `background`：这条就是「你在看」。10 秒内不发加入的断开。
  - 网页在看哪个房间（加入时、`room.switch` 时），调 `onViewed(key, roomId)`，app.ts 把它接到 C 的 `RemoteLinks.viewed`（C 来接，现在没接）。
  - 网页发来的：第一步只放行 `room.switch`、心跳、`message.ack`，别的丢掉。
  - 对方推来的（`remote/events.ts`）：按 `serverEventSchema` 校验，只转看房间用得到的这些：`room.snapshot`、`message.created/deleted/updated`、`room.cleared`、`messages.pruned`、`invocation.updated`、`whiteboard.updated/removed`、`todo.updated/removed`、`presence.changed`、`rooms.changed`、`room.deleted`、`room.access-ended`、`room.activity`、`mention`、`read-state.changed`、`error`。本机才有的（附近的 SuperHive、故障单、慢操作、插件、邮箱、`guest-rooms.changed`、`remote.mention`）、给 Agent 的、执行过程（第三步再加）都丢掉，免得对方冒充本机给网页推东西。快照里某一条坏了只丢那一条。
  - 每条连接每秒最多转 50 个事件，超了断开，网页重连后补拉。每台对方最多 4 条看房间的连接，多了断最早的那条，关闭码 4409、原因 `remote-paused`，网页据此显示「已暂停实时更新，点一下继续」。
  - 给网页的关闭码：4401 `remote-ended`（身份结束、这台被忘掉，不要重连）、4403 `remote-forbidden`（不是房主、名字不对）、4404 `remote-unknown`（编号对不上、没有访客身份）、4400 `remote-rejected`（对方拒绝加入，看前面那条 error）、4408 `remote-join-timeout`、4409 `remote-paused`、4429 `remote-flood`（重连后补拉）、4502 `remote-closed` / `remote-unreachable`（按退避重连）。断开前会先发一条 `{ type: "error", code: "REMOTE_…" }`。
- **`remote/attachments.ts`**（已做）：附件经本机取，20MB 封顶；按收到的内容认图片类型，不信对方说的；对方在 `X-Hive-Attachment-Sha256` 里写了 SHA-256 的（和消息里附件的 `sha256` 是同一个），收完核对。**和原来写的不一样**：是收完、核对完再给网页，不是边收边给，这样才做得到「对不上就不给」；图片局域网里很快。缓存在数据目录 `remote-cache/<编号>/<sha256>`（和 `guest-rooms.json` 同一个目录），300MB、7 天，满了先删最久没用的；`purge(key)` 整台删。「附件 ID → 内容」只在内存里。
- **忘掉、身份结束时一起清**：`GuestRoomsStore` 加了 `onChange`，`RemotePeers` 看到某台被忘掉、没了令牌或者标成 ended，就 `purge` 它：断开看房间的连接（4401），清能力缓存，附件缓存经 `onPurge` 整台删。
- **共用的假对方**（已做）：`apps/server/src/remote/test-pair.ts`。`startPeerHive()` 起对方，`startLocalHive(records)` 起本机这台（`guest-rooms.json` 事先记好、连对方带 `x-forwarded-for`、给出本机房主令牌和 joinToken），`peer.upload()` 传附件。C、E 的服务端测试照用。
- **依赖**：块 0。不等 A：对方是 0.9.6、没有 `federation` 的，按 `basic` 档照样转。
- **验收和测试**（`apps/server/src/remote/*.test.ts`）：
  - 读的接口都能转，回包和直接问对方的一样（去掉多余的字段）；
  - 不带凭据、只带 `joinToken`、带本机房间访客的令牌，调 `/remote/…` 和 `/remote/:key/ws` 都被拒；
  - 网页拿到的所有回包、事件里都没有访客令牌；
  - 169.254.169.254、本机 Hive 自己的端口、对方回跳转，都连不过去；网页只能传编号，传不进地址；
  - 对方回超长的、字段坏掉的、不认识类型的事件，丢掉，本机不报错；
  - 附件超过 20MB 断开，SHA-256 对不上的不给、不缓存；
  - 本机回环上，转接一跳多花的时间在 50 毫秒以内，给 E 的 0.5 秒留出余量。

### 块 C：后台连接，@ 推到飞书私聊（约两天半）

**服务端**（约一天半）：

- **`remote/links.ts`**：
  ```ts
  export class RemoteLinks {
    constructor(options: {
      peers: RemotePeers;
      guestRooms: GuestRooms;
      /** 本机有没有房主页面连着 /ws */
      ownerPagesOpen: () => boolean;
      /** 发给本机所有房主页面 */
      emit: (event: ServerEvent) => void;
      /** 实时收到一条 @ 你的：app.ts 接到 ImHub.notifyOwnerRemoteMention */
      onMention: (mention: RemoteMention, context: { hiveName?: string; roomName: string }) => void;
      now?: () => number;
    });
    start(): void;
    stop(): Promise<void>;
    /** 本机房主页面数变了：app.ts 在 /ws 加入、断开时调 */
    ownerPagesChanged(): void;
    /** 最近 @ 你的：每台最多 50 条，只在内存里 */
    mentions(key?: string): RemoteMention[];
    /** 网页在本机界面里看了这个房间：后台连接下次连时进它 */
    viewed(key: string, roomId: string): void;
  }
  ```
  - 每台有令牌、不是 ended 的对方一条连接：`participant.join { username, participantType: "human", roomId: 最近看过的或第一个房间, token: 访客令牌, background: 对方报了 presence.background 时为 true }`。
  - 对方没有 `presence.background` 的：只在 `ownerPagesOpen()` 为真时连，变成假以后过 5 分钟断开，回到每分钟问一次。
  - 收到的事件怎么处理：
    - `room.activity`：更新那个房间的未读和最近活跃；
    - `read-state.changed`：那个房间的未读清掉；
    - `rooms.changed`：`guestRooms.refresh(origin)`；
    - `mention`：记一条摘要；
    - 后台连接所在那个房间的 `message.created`，`mentions` 里有你在那边的名字：也记一条，同一条消息按 ID 去重；
    - `room.access-ended`：房间从列表里拿掉；
    - `SESSION_EXPIRED`、`SESSION_REVOKED`、4401 断开：状态改 ended，`peers.purge(key)`，不再重连。
  - 有变化就 `emit({ type: "guest-rooms.changed", server })`。新的 @ 就 `emit({ type: "remote.mention", … })`，再调 `onMention`。
  - 连上时用对方的 `/api/mentions?username=你在那边的名字` 补摘要。补回来的不发 `remote.mention`，不推飞书。
  - 断线重连：1、2、4 秒……最长 60 秒。
  - 对 `guest-rooms.json` 只多写一样 `pushMentions`，别的照旧。
- **路由**（加在 `guest-rooms-routes.ts`）：`GET /api/local/guest-rooms/mentions`，网页刚打开时拿最近的摘要；`PUT /api/local/guest-rooms/push-mentions`，开关。
- **飞书私聊**：照「通知、未读、搜索、飞书」那一节做。`im-hub.ts` 加 `notifyOwnerRemoteMention`；新文件 `im/remote-mention-card.ts`；`im-texts.ts` 加文案；`im-store.ts` 发出去以后清掉这类推送的 `text`、`rich_json`，1 小时没发出去的删掉。
- **接线**：`app.ts` 在建 `GuestRooms` 的地方（2095 行）后面建 `RemoteLinks`。`/ws` 上房主页面（principal 是房主、`participantType` 是 human）加入、断开时调 `ownerPagesChanged()`；`emit` 也只发给这些连接。

**网页**（约一天，等 D 合进去再做）：

- `use-room-connection.ts` 的全局事件里接这两个：
  - `guest-rooms.changed`：更新 `useRemoteServers`（`remote-servers-list.tsx` 198–411 行）里那一台，侧栏的未读点和 @ 角标跟着变。30 秒一次的轮询留着兜底，放宽到 2 分钟。
  - `remote.mention`：进 `useAttention`，右下角提示、系统通知、提示音都和本机房间的 @ 一样；提示上写是哪台 Hive；点了打开 `#@编号/房间ID` 那一条。
- 设置 →「通知」里加「别人的服务器」一组开关；侧栏那台服务器的右键菜单加一项「@ 我时推到飞书私聊」。

- **依赖**：块 0、B 的 `peers.ts`；网页那一半等 D。A 合进去之前，没有后台标记的那条路照样能测。
- **验收和测试**：
  - 后台连着时，对方在它加入的房间和别的房间各 @ 你一次，本机都收到，侧栏的 @ 角标对；对方那边你的已读位置不动；
  - 对方支持 `presence.background` 时，你在对方那边不显示在线；不支持时，本机页面全关 5 分钟后断开；
  - 被移出一个房间，10 秒内侧栏里收起；身份结束时状态变 ended，附件缓存清掉；
  - 飞书私聊：一条 @ 推一张卡片，写着谁、哪台 Hive 的哪个房间、开头一段，点了打开那一条；断线重连、本机重启不重推；补回来的旧 @ 不推；关了开关不推；没连飞书什么也不推；发出去以后 `im_deliveries` 里那一行没有正文；
  - 对方在名字、正文里塞的 markdown 链接、`<at>`、标题，在卡片里都只是字。

### 块 D：把 App.tsx 右边那块抽成 RoomWorkspace（约两天）

纯重构，本机房间的行为一点不变。

- **抽什么**：`App.tsx`（4596 行）右边房间那一块，搬到新文件 `apps/web/src/room-workspace.tsx`：
  - JSX：对话栏 `<section className="chat-panel">`（3614–3767 行：`ChatHeader`、`ChatNotices`、`MessageList`、`ShareBar`、`Composer`、`RunningChips`、`TerminalDock`），盖在上面的面板（3769–3845 行：`WorkspacePanel`、`ArtifactsPanel`、`ProgressOverviewPanel`、`WorktreePanel`），右边的 `SidePanel`（3847–3947 行）。
  - 按房间的状态和 hook：`useRoomData`（327 行）、`useRoomSide`、附件和产物、消息窗口和滚动、更早的消息、待发的消息、`useComposer`、跳到某条、待办、消息操作、按名字找任务，大致在 396–1027、1141–1287、1915–2187 行；还有换房间时（`switchRoomInPlace`，1751–1789 行）清房间状态的那部分。
  - 留在 App 的：左侧栏、`useRoomList`、`readState`、`useActivityData`、`useAttention`、⌘K、设置和各个对话框、右下角提示、状态栏、`RemoteRoomFrame`。原来从 App 传下去的布局、设置、菜单、提醒这些（`roomsCollapsed`、`panelWidths`、`setContextMenu`、`setGotoNotice`、`activeInvocations`……），变成 `RoomWorkspace` 的 props。
- **RoomSource**（新文件 `apps/web/src/room-source.ts`）：
  ```ts
  export type RoomSource = {
    /** 本机房间是 "local"，别人的是 "remote:编号" */
    id: string;
    /** 本机是 serverBase()；别人的是 `${serverBase()}/remote/${key}` */
    base: string;
    /** 本机照旧是 joinToken 或访客令牌；别人的是房主凭据（ownerToken 或 hod_…） */
    authToken: string;
    meta: MetaResponse;
    /** 别人的房间：isOwner 为 false，guest 照对方 /api/access 里这个房间的权限填，和 App 现在的 currentGuest 一样 */
    self: { username: string; isOwner: boolean; guest?: GuestAccess };
    /** 有它就是别人的房间：本机特有的东西一律不出现 */
    remote?: RemoteSource;
    /** 第一步别人的房间都是只读 */
    readOnly?: boolean;
  };
  ```
  D 只传本机那一个，`remote`、`readOnly` 还用不上。但 `RoomWorkspace` 里的 `base`、`authToken`、`isOwner`、访客权限都要从 `source` 里取，不再直接用 App 里的变量。
- **顺手改两处**：
  - `useRoomData` 的缓存现在按 `{ base, authToken }` 认，换了 `base` 就整个清掉（`use-room-data.ts` 76–99 行），最多记 5 个房间（`room-cache.ts`）。改成按「`source.id` + 房间 ID」记，本机和别人的房间来回切时谁也不清谁。这是「切回来马上显示」的前提。
  - `useRoomConnection` 加一个 `scope: "all" | "room"`。`"room"` 时只处理当前房间的事件，`rooms.changed`、`mention`、`room.activity` 这些全局事件一律不管。本机照旧 `"all"`，E 给别人的房间另开一条 `"room"` 的。别的先不动，尤其不挪全局事件那一段，免得和 C 的网页那一半打架。
- **怎么不和别人打架**：
  - 开工前在白板登记「App.tsx 冻结」。手上改 App.tsx 的分支先合进去，D 从最新的 main 开（corner-dock-over-remote 已经合了，10471388）。
  - D 做的这两天里，别的块不改 `App.tsx`、`use-room-data.ts`、`use-room-connection.ts`。要接到 App 的，先写在自己的新文件里，等 D 合进去再加那几行。
  - 分两个提交：第一个只搬代码（剪切、粘贴、补 props，不改逻辑），第二个再加 `RoomSource`、缓存和 `scope`。review 时先确认第一个是纯搬家。
- **依赖**：无，马上能开工。
- **验收和测试**：
  - `App.test.tsx`（102 条）和 web 的全量测试原样过，不改断言；
  - 新加 `room-workspace.test.tsx`：传一个假的 `RoomSource`，消息、成员、输入框的请求都发到这个 `base`；
  - 本机房间和另一个 `source` 的房间来回切，切回来不重新拉；
  - 手动点一遍：换房间、发消息、引用、答提问、终端、代码面板、手机上的布局。

### 块 E：只读界面和「用本机界面打开（预览）」（约两天半）

- **入口**：
  - `App.tsx` 的 `openRemoteRoomMenu`（2862–2924 行）里，「在新窗口打开」或「在新标签页打开」下面加「用本机界面打开（预览）」。对方是 `legacy`、`too-new` 档，或者身份已经结束时不放。
  - 深链接 `#@编号/房间ID`：`rooms.ts` 加 `remoteRouteFromHash()`，`roomIdFromHash()` 照旧只认本机的房间 ID。App 的 `hashchange`（1864–1872 行）认出它，就用本机界面打开。飞书卡片、右下角提示点进来的都走这条。
- **别人房间的来源**（新文件 `apps/web/src/remote-room-source.ts`）：用 `GET /remote/:key/source`、`/remote/:key/api/meta`、`/remote/:key/api/access` 拼出 `RoomSource`，`readOnly: true`。同一台的这三样在页面里记住，换房间不再问。
- **只读**：
  - 输入框的位置换成一行「这一版只能看。要说话，点『在对方页面打开』」和一个按钮。按钮用现成的 `useRemoteServers().openRoom`：桌面端嵌页面或新窗口，浏览器用交接码开新标签页。
  - 消息上的撤回、引用、答提问、停止、重试都不出现。
  - 本机特有的不出现：终端、代码面板、工作区、产物、改动、Worktree、邀请、带 Agent、绑飞书群、成员菜单里本机 Agent 那几项。统一在 `RoomWorkspace` 里按 `source.remote` 判断，不散到各个组件里。
- **一眼看出是别人的房间**：房间名旁边的「小明的 Hive · 访客」标签，悬停写对方地址、你在那边的名字、到什么时候；标题栏「…」里放「在对方页面打开」。
- **对方的内容怎么画**（新文件 `apps/web/src/remote-content.ts`，`message-markdown.tsx` 和 `message-list.tsx` 用它）：
  - 外链图片不自动加载，显示成「外链图片 · 点一下加载」；附件图片照常显示（经本机取）；
  - 提交号、分支名在别人的房间里不变成链接；
  - `#message/…` 只在这个房间里认；
  - 不认识的消息种类，显示一行「这条消息要新版 SuperHive 才能看」和「在对方页面打开」。
- **实时**：别人的房间另开一条 `useRoomConnection({ scope: "room" })`，连 `/remote/:key/ws`；本机那条照旧连着，全局事件还从它来。收到 4409 `remote-paused` 时显示「已暂停实时更新，点一下继续」。
- **已读**：看了就 `PUT /remote/:key/api/read-state`，和本机房间一样的时机。
- **连不上**：房间顶上黄条「连不上小明的 Hive，下面是 10:20 以前的消息」和「重试」，已经拉到的照常能看。
- **依赖**：D 合进去以后才动 `App.tsx`，在那之前先写上面几个新文件；联调要 B。
- **验收和测试**：
  - 浏览器和桌面端，看 0.9.6 和新版对方的房间：消息、成员、任务卡片、图片都对，深浅色都对；
  - **局域网里打开别人的房间，0.5 秒内显示消息**：从点菜单到第一屏消息画出来；两台机器，对方房间里有 100 条以上消息；开发版里用 `performance.mark` 打点，数字写进交付说明；
  - **切回这次打开过的房间，马上显示**：先从页面里的缓存画出来，不等网络，再补新的；
  - 对方发一条，本机 1 秒内出现；拔网线 30 秒再插上，不漏、不重复；
  - 对方发来超长的、带 HTML 和脚本的、字段坏掉的、不认识类型的消息，页面照常，不报错；外链图片不自动加载；
  - 别人的房间里看不到终端、代码面板、邀请这些本机的东西；
  - 端到端测试：一台假对方加本机，网页打开 `#@编号/房间ID`，消息出来，对方新发的也出来，被移出时收起。

## 已拍板

mac-book 在 #1288、#1291、#1295 拍板（rd-mini-claude 在 #1286、#1289、#1292 提问，#1290、#1293 解释）。第 2、4、6 条和原来的建议不一样，下面写的是定下来的做法。

1. **对方还没升级（0.9.6、0.9.7）时，也用本机界面的「基础档」**（照原建议）：
   - 跟着分步走：第一步只能看，第二步起能发、能撤回、能答提问、能传附件，其余的按钮灰着。
   - 理由：同事不一定马上升级。0.9.6 给访客的接口已经齐了，本机按自己的格式校验，风险可控。
2. **别人房间的聊天记录不存本机硬盘，打开时从对方服务器拉**：
   - 打开一个房间只请求一次：`room.snapshot` 一次给最近 100 条消息、成员和任务。往上翻用到才拉，一次 200 条。
   - 这次打开过的房间，消息留在页面里，切回来马上就有，再用 `afterSeq` 补上中间漏的。页面关了就没了。
   - 本机 Hive 只在内存里记几样小东西：每个房间有没有未读、最近活跃时间、最近 50 条 @ 你的摘要。附件照旧留一份小缓存（300MB、7 天）。
   - **第一步验收多两条**：局域网里打开别人的房间，0.5 秒内显示出消息；切回这次打开过的房间，马上显示。
   - 做不到就加磁盘缓存：每个房间存最近的消息，先显示缓存、再补新的。到那时要一起处理撤回、被移出时清掉。
3. **后台连着对方，但不算你在线**（照原建议）：
   - 对方升级了（能力清单里有 `presence.background`）的，后台连接一直连着，但不算你在线，只有你真打开那个房间才算。
   - 对方没升级的，本机有页面开着才连，页面全关了 5 分钟后断开，改回每分钟问一次未读。
   - 后台标记放在第一步，和能力清单一起发。
4. **别人房间里有人 @ 你，推到你自己的飞书私聊**：
   - 推送里写清谁 @ 你、哪台 Hive 的哪个房间、消息开头一段，点了能打开那条；
   - 不推进任何飞书群；
   - 默认开着，设置里按服务器关；
   - 放在第一步，和后台连接一起做。走哪条推送路径、怎么去重、怎么不留在硬盘上，见「通知、未读、搜索、飞书」。
5. **搜索和「提及我」统一搜左侧栏的所有房间**（照原建议）：
   - 搜别人的房间是当场去问对方的服务器，由它在自己的数据库里搜，所以能搜到完整的历史，不只是你打开看过的。
   - 结果不存在本机，标明是哪台 Hive；连不上的那台写一句。放在第三步。
6. **本机 Agent 能只读地读、搜别人那边的房间**：
   - 只在房主本人发起的任务里能用，和 `hive_mail_*`、`hive_room_post` 一样按 `ownerTask` 判断；
   - 通过本机 Hive 当场去问对方，读完就用，不留底；
   - 房间里的访客、别人发起的任务都不行；
   - 放在第三步之后。工具怎么设计见「本机 Agent 读、搜别人的房间」。
7. **第一步只读版不改默认打开方式**（照原建议）：
   - 第一步点别人的房间照旧打开对方页面，右键多一项「用本机界面打开（预览）」；
   - 第二步起浏览器默认用本机界面，第三步起桌面端也默认。

## 和正在做的事的关系

- **rd-mini-claude4 的 corner-dock-over-remote**（右边开着别人的房间时，提示也放右下角）：照常做，不冲突。本机界面画的房间不存在被盖住的问题。但到第四步以前，嵌页面一直是默认，以后也要给老版本兜底，那个修复一直有用。它改了 `App.tsx`，已经合进 GitHub main（10471388），块 D 从它之后的 main 开。
- **附近的 SuperHive**：对方的 Hive ID 已经在 mDNS 的 TXT 里了。第一步让 `/api/meta` 也报 `hiveId`（块 0、块 A）。转接的编号第一步还按地址算；以后改用 Hive ID，对方换了 IP 也认得出。
- **一个访客进多个房间**（已合）：后台连接一条就能覆盖这台服务器上你能进的所有房间，正好用上。

## 还没定、要实测的

- 对方同一个访客身份同时连好几条 WebSocket：网页开一个、本机后台一条、看房间的再几条。代码上看是允许的（浏览器开几个标签页也是这样），但在线状态和「正在看」怎么算，要在两台机器上实测。
- 对方 `/ws` 没检查 Origin。本机 Hive 连过去不受影响，但这一点要在安全 review 里过一遍。
- 后台连接加入「最近看过的房间」时：
  - 别的房间的 `mention` 和 `room.activity` 是不是一定能收到：代码里看是这样（`app.ts` 1273–1311 行按访客能进的房间过滤）；
  - 那个房间的未读会不会被吃掉：代码里看不会（见「两种连接」）；
  - 那个房间的 @ 本机能不能从 `message.created` 里认出来。
  - 这三条第一步都要用测试钉住：后台连接连着、对方在这个房间和别的房间各发几条 @ 你的，本机的未读和 @ 都对，对方那边你的已读位置不动。
- `App.tsx` 拆出 `RoomWorkspace` 的工作量，是按现在的代码估的。拆的时候要是发现全局状态缠得比预想的多，第一步会多出一周左右。
- 带 `background` 的连接不新建成员记录（块 A）：对方加入流程里 `upsertParticipant` 之后，快照、任务、已读这些地方是不是都离得开成员记录，要核对。离不开的话，退一步：照常建记录，但状态一直是离线，成员列表里按「从没上过线」不显示。
- 飞书卡片发出去以后清掉正文（块 C）：`im_deliveries` 还被卡片回调、引用回复找推送用（按 `external_id` 找回推送）。别人房间的 @ 卡片上只有一个链接按钮，没有回调；但你在飞书里引用回复这张卡片时会怎样，要核对。第一步是只读，在飞书里回复不会发到对方房间，按普通私聊消息处理。要不要支持从飞书回到别人的房间，第二步再定。
- 0.5 秒的验收（块 E）：本机回环上测不出局域网的延迟，要在两台机器上实测。打开一次是三个 HTTP 请求加一条 WebSocket 的快照，要是超了，先把 `source`、`meta`、`access` 合成一个请求，再考虑磁盘缓存。
