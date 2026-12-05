/* global window, localStorage, Response, URL, MessageEvent */
// 截图用的测试替身：沙箱不连飞书、微信，「连接 IM」弹窗的各个状态都由这里造。
// 用法：pnpm screenshot --url $SANDBOX_URL --init-script scripts/fixtures/im.js \
//   --action eval:"localStorage.setItem('im-fixture','list')" --action "click:.sidebar-action[aria-haspopup=dialog]"
// 场景放在 localStorage 的 im-fixture 里（页面加载前读一次，之后改了要刷新）：
//   empty        还没有连接
//   list         三个连接：正常、需要重新扫码、推送暂停（个人微信关了自动分房间）
//   waiting_scan / scanned / need_code / connecting / failed / succeeded
//                「新增连接」里点扫码后停在这个状态（二维码是占位图）
//   groups       同 list，另外当前房间里多几条飞书群消息（没 @ 机器人的同步消息、补进来的历史、@ 机器人的、
//                群里别的机器人发的：有名字的、拿不到名字的「机器人-末 4 位」、补进来的历史）
// 除 empty 外，「管理房间 → 飞书群」都列出五个群：全部消息已同步（群里其他机器人的消息要更新授权）、要更新授权、
// 等管理员批准、关掉了同步、全部消息已同步（群里其他机器人的消息等管理员批准）
(() => {
  const scene = localStorage.getItem("im-fixture") ?? "list";
  const now = Date.now();
  const iso = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
  const json = (body, status = 200) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    );
  const delivery = (extra = {}) => ({ pending: 0, filtered: 0, ...extra });
  const connection = (n, extra) => ({
    id: `2000000${n}-0000-4000-8000-000000000000`,
    roomId: "build",
    roomName: "build",
    ownerName: "rd",
    level: "mine",
    locale: "zh-CN",
    scope: "all",
    status: "connected",
    createdAt: iso(60 * 24 * 3),
    delivery: delivery({ lastSentAt: iso(4) }),
    lastInboundAt: iso(12),
    ...extra,
  });
  const connections =
    scene === "empty"
      ? []
      : [
          connection(1, { channel: "feishu", label: "SuperHive 助手" }),
          connection(2, {
            channel: "feishu",
            label: "研发群机器人",
            status: "error",
            attention: "relogin",
            detail: "飞书凭据已过期",
          }),
          connection(3, {
            channel: "wechat",
            label: "个人微信",
            autoRoute: false,
            attention: "needs_message",
            heldSince: iso(25),
            delivery: delivery({ lastSentAt: iso(40), pending: 3 }),
          }),
        ];
  // 二维码占位：黑白格子的 SVG，只看排版
  const cells = Array.from({ length: 21 * 21 }, (_, i) =>
    (i * 7919) % 5 < 2
      ? `<rect x="${i % 21}" y="${Math.floor(i / 21)}" width="1" height="1"/>`
      : "",
  ).join("");
  const qr = `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-2 -2 25 25" shape-rendering="crispEdges"><rect x="-2" y="-2" width="25" height="25" fill="#fff"/>${cells}</svg>`,
  )}`;
  let login;
  const loginView = (channel) => {
    const status = scene === "list" || scene === "empty" ? "waiting_scan" : scene;
    return {
      id: "30000000-0000-4000-8000-000000000000",
      channel,
      roomId: "build",
      status,
      ...(["waiting_scan", "scanned", "need_code", "connecting"].includes(status)
        ? { qrDataUrl: qr, qrUrl: "https://example.com/qr" }
        : {}),
      ...(status === "failed" ? { error: "二维码已过期，请重新扫码" } : {}),
    };
  };
  const group = (n, extra) => ({
    connectionId: connections[0]?.id ?? "20000001-0000-4000-8000-000000000000",
    chatId: `oc_fixture_${n}`,
    roomId: "build",
    status: "bound",
    level: "tasks",
    memberPolicy: "approve",
    syncName: true,
    syncAll: true,
    connectionLabel: "SuperHive 助手",
    approvedMembers: 0,
    createdAt: iso(60 * 24 * 2),
    updatedAt: iso(30),
    ...extra,
  });
  let groups =
    scene === "empty"
      ? []
      : [
          group(1, { name: "DDD 讨论群", approvedMembers: 6, memberPolicy: "open" }),
          group(2, {
            name: "产品需求评审与上线排期沟通群（2026 Q4 大版本，含设计、测试、运营）",
            connectionId: connections[1]?.id,
            connectionLabel: "研发群机器人",
            allMessages: "needs_upgrade",
            approvedMembers: 12,
          }),
          group(3, { name: "设计走查", level: "quiet", allMessages: "awaiting_approval" }),
          group(4, { name: "客服反馈", syncAll: false, syncName: false }),
          group(5, { name: "运维值班", botMessages: "awaiting_approval", approvedMembers: 3 }),
        ];
  if (groups[0]) groups[0] = { ...groups[0], botMessages: "needs_upgrade" };
  const groupKey = (path) => path.split("/").slice(4).map(decodeURIComponent).join(":");
  if (scene === "groups") {
    // 当前房间里的飞书群消息：网页按 meta.via 显示「来自飞书群」标记
    const NativeWebSocket = window.WebSocket;
    const person = (n, name, type = "human") => ({
      senderId: `4000000${n}-0000-4000-8000-000000000000`,
      senderName: name,
      senderType: type,
    });
    const chats = [
      [
        person(1, "张三"),
        "这周的发布窗口定在周四晚上吧，周五有活动",
        95,
        { passive: true, sentAt: iso(60 * 26) },
      ],
      [
        person(2, "李四"),
        "可以，我把回滚预案也整理一下发群里",
        94,
        { passive: true, sentAt: iso(60 * 25) },
      ],
      // 群里别的机器人（智能体）发的：按它在群里的名字记；拿不到名字时叫「机器人-末 4 位」
      [
        person(5, "飞书项目助手"),
        "【日报】昨日新建需求 3 个、关闭 5 个，延期 1 个：支付回调重试",
        93,
        { passive: true, bot: true, sentAt: iso(60 * 24) },
      ],
      [person(3, "rd"), "周四可以，注意别和数据库迁移撞上", 50, { passive: true }],
      [person(1, "张三"), "@rd-claude 帮我看下发布清单里还缺什么", 12, {}],
      [
        person(4, "rd-claude", "agent"),
        "清单里还缺灰度比例和回滚负责人，其余都齐了。",
        11,
        undefined,
      ],
      [person(2, "李四"), "回滚我来负责，灰度先 10%", 6, { passive: true }],
      [
        person(6, "机器人-7f3a"),
        "部署流水线 #482 成功，耗时 6 分 12 秒",
        5,
        { passive: true, bot: true },
      ],
      [
        person(5, "飞书项目助手"),
        "发布清单已同步到需求单，请确认灰度比例（这条 @ 了机器人，也只同步）",
        4,
        { passive: true, bot: true },
      ],
    ];
    window.WebSocket = class extends NativeWebSocket {
      addEventListener(type, listener, options) {
        if (type !== "message") return super.addEventListener(type, listener, options);
        return super.addEventListener(
          type,
          (event) => {
            const data = JSON.parse(event.data);
            if (data.type !== "room.snapshot") return listener.call(this, event);
            const roomId = data.self.roomId;
            let seq = data.latestSeq;
            const traceId = "50000000-0000-4000-8000-000000000000";
            const extra = chats.map(([sender, content, minutesAgo, via], index) => ({
              id: `6000000${index}-0000-4000-8000-000000000000`,
              roomId,
              seq: (seq += 1),
              ...sender,
              content,
              mentions: [],
              traceId,
              hopCount: 0,
              createdAt: iso(minutesAgo),
              ...(via ? { via: { channel: "feishu", ...via } } : {}),
            }));
            data.messages = [...data.messages, ...extra];
            data.latestSeq = seq;
            listener.call(this, new MessageEvent("message", { data: JSON.stringify(data) }));
          },
          options,
        );
      }
    };
  }
  const original = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const path = new URL(url, window.location.href).pathname;
    const method = (init.method ?? "GET").toUpperCase();
    if (/^\/api\/rooms\/[^/]+\/im\/groups$/.test(path))
      return json({ groups, feishu: true, needsRescan: false });
    if (path.startsWith("/api/im/groups/")) {
      const key = groupKey(path);
      const match = (item) => `${item.connectionId}:${item.chatId}` === key;
      if (method === "DELETE") {
        groups = groups.filter((item) => !match(item));
        return json({ ok: true });
      }
      const patch = JSON.parse(init.body ?? "{}");
      groups = groups.map((item) => (match(item) ? { ...item, ...patch } : item));
      return json(groups.find(match) ?? { error: "not found" }, groups.some(match) ? 200 : 404);
    }
    if (path === "/api/im/channels")
      return json({ feishu: { enabled: true }, wechat: { enabled: true } });
    if (path === "/api/im/connections") return json({ connections });
    if (/^\/api\/rooms\/[^/]+\/im$/.test(path)) return json({ connections });
    if (/^\/api\/rooms\/[^/]+\/im\/login$/.test(path) && method === "POST") {
      const body = JSON.parse(init.body ?? "{}");
      login = loginView(body.channel ?? "feishu");
      return json(login);
    }
    if (path.startsWith("/api/im/logins/")) {
      if (method === "DELETE" && login) login = { ...login, status: "cancelled" };
      return json(login ?? { error: "not found" }, login ? 200 : 404);
    }
    if (path.startsWith("/api/im/connections/") && path.endsWith("/auto-route")) {
      const id = path.split("/")[4];
      const { autoRoute } = JSON.parse(init.body ?? "{}");
      const index = connections.findIndex((item) => item.id === id);
      if (index >= 0) connections[index] = { ...connections[index], autoRoute };
      return json(connections[index] ?? { error: "not found" }, index >= 0 ? 200 : 404);
    }
    if (path.startsWith("/api/im/connections/")) return json(connections[0]);
    return original(input, init);
  };
})();
