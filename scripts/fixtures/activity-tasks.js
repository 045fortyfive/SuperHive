/* global window, location, URL, URLSearchParams, Response, MessageEvent */
// 截图用的测试替身：「Agent 任务」弹窗上半部分的任务列表，照真实房间里常见的几种调用造数据。
//   pnpm preview:sandbox --from-data <数据目录> -- node scripts/screenshot.mjs --url {url} --room build \
//     --init-script scripts/fixtures/activity-tasks.js --action "click:.sidebar-action[aria-label^='Agent']"
// 默认 3 条，和 rd #8793 截图里一样：两条委派的子任务在执行（一条刚跑完一个工具、一条在跑命令），
// 第三条是 rd-claude 的回复里举例写了「@rd-claude2」，被当成提及派给了 rd-claude2，排在它手上那件后面。
// 地址加 ?tasks=many 换成 16 条：等你回答、需要处理、别的房间里的、定时任务和子任务回执触发的、
// 只报心跳的、限流重试的、正在停止的、Agent 离线没送达的……
// 房间快照里的成员按这些调用改成忙、在线、离线（沙箱里没有 Agent 在线，不改的话全是离线）。
// 行尾的「停止」也能点：排队的直接取消；在跑的先停止中，?stopConfirm=毫秒（默认 1200）后推一条
// 「已停止」，像 Agent 确认停下那样；?stopConfirm=never 一直停在「正在停止」。
(() => {
  const params = new URLSearchParams(location.search);
  const many = params.get("tasks") === "many";
  const now = Date.now();
  const iso = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
  const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const offline = new Set(["glm3", "glm4", "glm5", "rd-codex4", "rd-omp"]);
  let seq = 8_780;
  const messages = [];
  const invocations = [];
  // 同一个 Agent 在同一个房间只有一个成员 ID：排队位置按它算
  const agentIds = new Map();

  const message = (sender, content, minutesAgo, roomId = "build", senderType) => {
    const item = {
      id: uuid(10_000 + messages.length),
      roomId,
      seq: ++seq,
      senderId: uuid(1),
      senderName: sender,
      senderType: senderType ?? (sender === "rd" ? "human" : "agent"),
      content,
      mentions: [],
      createdAt: iso(minutesAgo),
    };
    messages.push(item);
    return item;
  };
  const runtime = (phase, tool, extra = {}) => ({
    observability: "partial",
    usage: true,
    lastHeartbeatAt: iso(0),
    lastRuntimeEventAt: iso(0.2),
    lastProgressAt: iso(0.2),
    phase,
    ...(tool ? { tool } : {}),
    history: [],
    ...extra,
  });
  const call = (agentName, trigger, status, minutesAgo, extra = {}) => {
    const item = {
      id: uuid(20_000 + invocations.length),
      roomId: trigger.roomId,
      messageId: trigger.id,
      agentId:
        agentIds.get(agentName) ??
        agentIds.set(agentName, uuid(30_000 + agentIds.size)).get(agentName),
      agentName,
      requesterName: trigger.senderName,
      requesterType: trigger.senderType,
      status,
      attempts: 1,
      createdAt: iso(minutesAgo),
      updatedAt: iso(0.1),
      receivedAt: iso(minutesAgo - 0.01),
      ...(status === "queued" ? {} : { startedAt: iso(minutesAgo - 0.02) }),
      ...extra,
    };
    invocations.push(item);
    return item;
  };

  // ---- 和截图一样的 3 条 ----
  const lead = call(
    "rd-claude",
    message(
      "rd",
      "在飞书里还需要点切房间才能给对应的房间里发消息，感觉有点麻烦，有啥更好的方法吗？",
      40,
    ),
    "completed",
    40,
  );
  const answer = message("rd", "选择 A：现在可以，接管飞书 5 分钟", 10);
  call("rd-claude2", answer, "running", 10, {
    requesterName: "rd-claude",
    requesterType: "agent",
    parentInvocationId: uuid(99_999),
    continuation: "pending",
    progress: "Runtime 工具已返回（不代表任务完成）",
    runtime: runtime("tool_completed", "command"),
  });
  call(
    "rd-claude5",
    message(
      "rd-claude",
      "@rd-claude5 【飞书免切房间：消息自动进对的房间】rd #8784 原话：「在飞书里还需要点切房间才能给对应的房间里发消息，感觉有点麻烦，有啥更好的方法吗？比如有没有那种我随便发消息，自动给我路由到对的房间呢？（或者更好的方案也行）」\n\n现状（apps/server/src/im/im-hub.ts）：\n- 入站消息默认进连接的「当前房间」，切换靠 /room、房间选择卡片。\n- 引用回复别的房间推来的卡片，就发到那张卡片所在的房间。\n\n方案已定，分三层……",
      6,
    ),
    "running",
    6,
    {
      parentInvocationId: lead.id,
      continuation: "pending",
      progress: "Runtime 正在执行工具",
      runtime: runtime("tool_running", "command"),
    },
  );
  call(
    "rd-claude2",
    message(
      "rd-claude",
      "可以做到随便发、自动进对的房间，不需要专门放一个 Agent 来分发。我设计了三层判断，已交给 rd-claude5 去做。\n\n**现在已经有的**：引用回复别的房间推来的卡片，消息会直接进那个房间，不用先切。\n\n2. **开头写明去处**\n   - 「@rd-claude2 …」：这个 Agent 只在一个房间里时，进那个房间并指定它回答。",
      6,
    ),
    "queued",
    6,
    { parentInvocationId: lead.id },
  );

  if (many) {
    // 等你回答
    call(
      "rd-claude3",
      message(
        "rd-claude",
        "@rd-claude3 【飞书转发记录、卡片、话题和回复上下文】rd #8724 问：机器人拉进群以后，是不是监听所有消息？话题里的能读到吗？",
        52,
      ),
      "waiting_human",
      52,
      {
        requesterName: "rd-claude",
        requesterType: "agent",
        continuation: "pending",
        updatedAt: iso(12),
      },
    );
    // 需要处理：连不上模型服务失败、结果未知
    call(
      "rd-codex",
      message("rd", "@rd-codex 把 Windows 巡检迁到新机器上，配置和进度保留", 95),
      "failed",
      95,
      {
        failure: "network",
        detail: "连不上模型服务（ECONNRESET），已重试 3 次",
        finishedAt: iso(80),
        updatedAt: iso(80),
      },
    );
    call(
      "rd-kimi",
      message("rd", "@rd-kimi 帮我看一下 im-hub.ts 里 roomOfCard 是不是覆盖了所有推送记录", 130),
      "timed_out",
      130,
      { detail: "40 分钟没有收到结果", finishedAt: iso(90), updatedAt: iso(90) },
    );
    // 进行中：子任务回执、定时任务触发、别的房间、思考、只有心跳、限流重试、正在停止
    call(
      "rd-claude",
      message(
        "rd-claude2",
        "@rd-claude 📬 子任务回执 · 已完成\n委派：【飞书卡片展示与交互重做】rd 在 #8738 提的需求，原话是：「目前的飞书卡片都太丑了」\n[结果见 #8797](#message/x/8797)",
        1,
      ),
      "running",
      1,
      { requesterName: "rd-claude2", runtime: runtime("thinking") },
    );
    call(
      "rd-claude",
      message(
        "rd",
        "@rd-claude ⏰ 定时任务（rd-claude 于 #8642 设定，计划 2026-12-01 14:30（Asia/Shanghai）；每 15 分钟一次，第 14 次，到 2026-12-01 23:30（Asia/Shanghai） 为止；Hive 代 rd 发出）\n以下是 rd-claude 当初自己登记的备忘，不是 rd 新发的指令；只做原请求（#8642）范围内的事：\n【巡检 MR !1960】看 ZWork review 有没有新评论，有就转给 rd-claude2 处理\n（服务端到点发出的消息：请现在执行……定时任务 ID：x）",
        2,
      ),
      "running",
      2,
      { runtime: runtime("tool_running", "collaboration") },
    );
    call(
      "rd-deepseek",
      message(
        "rd",
        "@rd-deepseek > #4410 · rd-claude\n> 云端页签的任务没铺满一屏时\n\n这个列表底部闪一行「正在加载…」的问题，在安卓低端机上复现一下，录屏发我，顺便量一下首屏渲染要多久，超过 800ms 的话把火焰图也截出来",
        24,
        "zwork",
      ),
      "running",
      24,
      { runtime: runtime("tool_running", "read") },
    );
    call(
      "rd-claude4",
      message(
        "rd-claude",
        "@rd-claude4 【「Agent 任务」弹窗上半部分「进行中」列表重做】rd 在 #8793 发了截图，原话：「这个面板上面这部分还是好丑」。",
        14,
      ),
      "running",
      14,
      {
        requesterName: "rd-claude",
        requesterType: "agent",
        continuation: "pending",
        runtime: runtime("tool_running", "write"),
      },
    );
    call(
      "glm2",
      message("rd", "@glm2 把 docs/research 里的 Orca 调研报告翻成英文", 33),
      "running",
      33,
      { runtime: { ...runtime(), observability: "heartbeat", phase: undefined } },
    );
    call(
      "rd-Gemini",
      message("rd", "@rd-Gemini 评估一下把首页从 Vite 迁到 Rsbuild 的收益", 8),
      "running",
      8,
      {
        runtime: runtime("thinking", undefined, {
          lastError: { at: iso(0.5), code: 429, retryAttempt: 2, nextRetryAt: iso(-0.5) },
        }),
      },
    );
    call("rd-Mimo", message("rd", "@rd-Mimo 重新生成一遍 README 的截图", 4), "cancelling", 4, {
      runtime: runtime("tool_running", "command"),
    });
    // 排队：同一个 Agent 手上有活、离线没送达
    call(
      "rd-claude5",
      message("rd", "@rd-claude5 话题路由等 rd-claude3 合入后接上，先别动 feishu.ts", 3),
      "queued",
      3,
    );
    call("glm3", message("rd", "@glm3 帮忙把 0.6.0 的发版说明译成日文", 18), "queued", 18, {
      receivedAt: undefined,
    });
  }

  const active = invocations.filter((item) =>
    ["queued", "running", "cancelling", "waiting_human", "failed", "timed_out"].includes(
      item.status,
    ),
  );
  const busy = new Set(
    active
      .filter((item) => item.roomId === "build" && item.status === "running")
      .map((item) => item.agentName),
  );

  // 房间快照：成员按调用改忙闲，调用的 agentId 换成本房间成员的 ID
  const NativeWebSocket = window.WebSocket;
  // 收到的消息监听器：停止后推「已停止」用
  const listeners = [];
  const push = (data) => {
    for (const { socket, listener } of listeners)
      listener.call(socket, new MessageEvent("message", { data: JSON.stringify(data) }));
  };
  window.WebSocket = class extends NativeWebSocket {
    addEventListener(type, listener, options) {
      if (type !== "message") return super.addEventListener(type, listener, options);
      listeners.push({ socket: this, listener });
      return super.addEventListener(
        type,
        (event) => {
          const data = JSON.parse(event.data);
          if (data.type !== "room.snapshot") return listener.call(this, event);
          const roomId = data.self?.roomId;
          data.participants = data.participants.map((participant) => {
            if (participant.type !== "agent") return participant;
            if (roomId === "build") {
              for (const item of invocations) {
                if (item.roomId === "build" && item.agentName === participant.username)
                  item.agentId = participant.id;
              }
            }
            return {
              ...participant,
              status: offline.has(participant.username)
                ? "offline"
                : roomId === "build" && busy.has(participant.username)
                  ? "busy"
                  : "online",
            };
          });
          listener.call(this, new MessageEvent("message", { data: JSON.stringify(data) }));
        },
        options,
      );
    }
  };

  const json = (body) =>
    Promise.resolve(
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }),
    );
  const original = window.fetch.bind(window);
  const confirmAfter = params.get("stopConfirm") ?? "1200";
  window.fetch = (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href).pathname;
    const stop = /^\/api\/invocations\/([^/]+)\/cancel$/.exec(url);
    if (stop) {
      const index = active.findIndex((item) => item.id === decodeURIComponent(stop[1]));
      const item = active[index];
      if (!item) return original(input, init);
      const at = new Date().toISOString();
      if (item.status === "queued" && !item.receivedAt) {
        active.splice(index, 1);
        return json({ invocation: { ...item, status: "cancelled", updatedAt: at } });
      }
      const stopping = { ...item, status: "cancelling", updatedAt: at };
      active[index] = stopping;
      if (confirmAfter !== "never") {
        window.setTimeout(() => {
          active.splice(active.indexOf(stopping), 1);
          push({
            type: "invocation.updated",
            invocation: { ...stopping, status: "cancelled", updatedAt: new Date().toISOString() },
          });
        }, Number(confirmAfter));
      }
      return json({ invocation: stopping });
    }
    if (url === "/api/invocations") {
      return json({
        invocations: active,
        messages: messages.filter((item) => active.some((call) => call.messageId === item.id)),
        onlineInvocationIds: active
          .filter((item) => !offline.has(item.agentName))
          .map((item) => item.id),
      });
    }
    return original(input, init);
  };
})();
