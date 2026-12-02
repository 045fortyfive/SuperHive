/* global window, location, URL, URLSearchParams, Response, MessageEvent */
// 截图用的测试替身：侧栏里绑了飞书群的房间归成的「飞书」组。沙箱不连飞书，房间摘要里没有 imGroups，这里补上。
//   pnpm preview:sandbox -- node scripts/screenshot.mjs --url {url} \
//     --init-script scripts/fixtures/room-groups.js --height 1300
// 页面加载时先用本机房主令牌在沙箱里建好下面这些房间（已有就跳过），所以房间都是真的、点得进去：
// 14 个 fs- 开头的当成绑了飞书群（fs-multi 绑了 3 个），fs-pinned 也绑了飞书但置顶，另有 3 个普通房间。
// 几个房间标成有未读；fs-ops 有任务在跑，fs-frontend 有一个失败的任务等处理。
// 地址加 ?rooms=few 只建 2 个飞书房间；?pins=fs-pinned,group:feishu 设置开始时的置顶顺序（默认只置顶 fs-pinned，
// group:feishu 是整组置顶的「飞书」组）。沙箱 Server 不知道哪些房间绑了群，组的位置（groupPinned）也在这里补上，
// 页面上改置顶时跟着记下新的顺序。
(() => {
  const params = new URLSearchParams(location.search);
  const few = params.get("rooms") === "few";
  let pins = (params.get("pins") ?? "fs-pinned").split(",").filter(Boolean);
  const now = Date.now();
  const iso = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
  const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

  // [id, 名字, 绑了几个飞书群（0 是普通房间）, 几分钟前有消息, 有没有未读]
  const all = [
    ["build", "build", 0, 3, true],
    ["autoclaw-web", "autoclaw-web", 0, 8, false],
    ["fs-frontend", "大前端", 1, 5, false],
    ["fs-bot", "客服机器人调优", 1, 9, true],
    ["fs-align", "需求对齐", 1, 14, false],
    ["fs-ddd", "DDD", 1, 20, true],
    ["fs-ops", "运维值班", 1, 26, false],
    ["fs-multi", "产品和研发", 3, 33, false],
    ["fs-design", "设计评审", 1, 41, false],
    ["fs-qa", "测试回归", 1, 55, true],
    ["fs-data", "数据看板", 1, 70, false],
    ["fs-sales", "销售周报", 1, 95, false],
    ["fs-hr", "招聘面试协调", 1, 130, false],
    ["fs-legal", "法务合同审核", 1, 200, false],
    ["fs-market", "市场活动", 1, 300, false],
    ["fs-long", "一个名字特别长的飞书群看看名字放不下时怎么省略", 1, 420, false],
    ["fs-pinned", "置顶的飞书群", 1, 2, false],
    ["docs", "docs", 0, 600, false],
  ];
  const rooms = few
    ? all.filter(([id]) => !id.startsWith("fs-") || ["fs-frontend", "fs-ddd"].includes(id))
    : all;
  const byId = new Map(rooms.map((item) => [item[0], item]));

  const original = window.fetch.bind(window);
  const json = (body) =>
    Promise.resolve(
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }),
    );

  // 建房间、置顶：只在页面第一次拉房间列表前做一次
  let ready;
  const ensureRooms = () =>
    (ready ??= (async () => {
      const meta = await original("/api/meta").then((response) => response.json());
      const token = meta.joinToken;
      if (!token) return;
      const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
      for (const [id, name] of rooms) {
        await original("/api/rooms", {
          method: "POST",
          headers,
          body: JSON.stringify({ id, name, createdBy: "rd" }),
        }).catch(() => undefined);
      }
      await original("/api/room-pins", {
        method: "PUT",
        headers,
        body: JSON.stringify({ roomIds: pins }),
      }).catch(() => undefined);
    })());

  /** 补上飞书群个数、整组置顶时组的位置、最近活跃时间和未读（已读位置是 0，有 unreadSeq 就算未读） */
  const decorate = (room) => {
    const item = byId.get(room.id);
    if (!item) return room;
    const [, , groups, minutesAgo, unread] = item;
    const groupPinned = groups ? pins.indexOf("group:feishu") : -1;
    return {
      ...room,
      ...(groups ? { imGroups: groups } : {}),
      ...(groupPinned >= 0 ? { groupPinned } : {}),
      lastActivityAt: iso(minutesAgo),
      ...(unread ? { latestSeq: 3, unreadSeq: 3 } : {}),
    };
  };

  // 两个任务：一个在跑、一个失败等处理（失败的会进「需要你处理」，侧栏房间行标橙色计数）
  const messages = [];
  const invocations = [];
  const call = (roomId, agentName, status, minutesAgo) => {
    if (!byId.has(roomId)) return;
    const message = {
      id: uuid(10_000 + messages.length),
      roomId,
      seq: 2,
      senderId: uuid(1),
      senderName: "rd",
      senderType: "human",
      content: `@${agentName} 帮忙看一下这周的数据`,
      mentions: [agentName],
      createdAt: iso(minutesAgo),
    };
    messages.push(message);
    invocations.push({
      id: uuid(20_000 + invocations.length),
      roomId,
      messageId: message.id,
      agentId: uuid(30_000 + invocations.length),
      agentName,
      requesterName: "rd",
      requesterType: "human",
      status,
      attempts: 1,
      createdAt: iso(minutesAgo),
      updatedAt: iso(0.1),
      receivedAt: iso(minutesAgo - 0.01),
      startedAt: iso(minutesAgo - 0.02),
      ...(status === "failed" ? { error: "连不上模型服务" } : {}),
    });
  };
  call("fs-ops", "rd-claude2", "running", 4);
  call("fs-frontend", "rd-claude3", "failed", 12);

  window.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href);
    if (url.pathname === "/api/rooms" && (init.method ?? "GET") === "GET") {
      await ensureRooms();
      const response = await original(input, init);
      if (!response.ok) return response;
      const body = await response.json();
      return json({ ...body, rooms: body.rooms.map(decorate) });
    }
    // 页面上改置顶（整份写回）：先记下新顺序，Server 随后推来的房间变更按它补组的位置
    if (url.pathname === "/api/room-pins" && init.method === "PUT") {
      pins = JSON.parse(init.body).roomIds;
      return original(input, init);
    }
    if (url.pathname === "/api/invocations") {
      return json({
        invocations,
        messages,
        onlineInvocationIds: invocations.map((item) => item.id),
      });
    }
    return original(input, init);
  };

  // Server 推来的房间变更（建房间、置顶）不带 imGroups：同样补上
  const NativeWebSocket = window.WebSocket;
  window.WebSocket = class extends NativeWebSocket {
    addEventListener(type, listener, options) {
      if (type !== "message") return super.addEventListener(type, listener, options);
      return super.addEventListener(
        type,
        (event) => {
          const data = JSON.parse(event.data);
          if (data.type !== "rooms.changed" || !data.room) return listener.call(this, event);
          data.room = decorate(data.room);
          listener.call(this, new MessageEvent("message", { data: JSON.stringify(data) }));
        },
        options,
      );
    }
  };
})();
