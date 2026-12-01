/* global window, location, URL, URLSearchParams, Response, MessageEvent */
// 截图用的测试替身：沙箱里 /api/local/* 是关的，Server 也不推故障单和慢操作。
// 和 local-agents.js 一起用（它负责假装页面开在 Server 所在电脑上）：
//   pnpm screenshot --url $SANDBOX_URL --init-script scripts/fixtures/local-agents.js \
//     --init-script scripts/fixtures/incidents.js --action "click:[aria-label^='故障']"
// 给出几张故障单（升级给人、待处理、修复中、已解决、外部原因）、一条待批准的规则提议和几条慢操作
// （含两条主线程卡顿）。
// 地址里加 ?slowOps=60 再多造 60 条慢操作，看列表很长时弹窗怎么滚；
// ?incidents=empty 只留已生效的规则（没有故障单、没有待批准的提议），看空状态。
(() => {
  const now = Date.now();
  const ago = (minutes) => new Date(now - minutes * 60_000).toISOString();
  let sequence = 0;
  const incident = (patch) => {
    sequence++;
    return {
      id: `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
      fingerprint: `server:TypeError:f${sequence}`,
      origin: "internal",
      source: "server",
      title: "TypeError: Cannot read properties of undefined",
      status: "open",
      count: 3,
      recentCount: 3,
      firstSeenAt: ago(600),
      lastSeenAt: ago(sequence * 7),
      samples: [
        {
          at: ago(sequence * 7),
          route: "GET /api/rooms/:id/worktrees",
          roomId: "build",
          codeVersion: "1af233a0d1e2f3a4b5c6",
          stack:
            "TypeError: Cannot read properties of undefined (reading 'branch')\n    at listWorktrees (apps/server/src/worktrees.ts)\n    at handler (apps/server/src/app.ts)",
        },
      ],
      failedAttempts: 0,
      dispatches: [],
      reopenedCount: 0,
      updatedAt: ago(sequence * 7),
      ...patch,
    };
  };
  const incidents = [
    incident({
      status: "escalated",
      title: "invocation.stale：Bridge 报告完成但 Server 仍在等待（claude）",
      source: "invocation",
      count: 7,
      failedAttempts: 2,
      noteText: { key: "incident.note.escalatedAttempts", params: { count: 2 } },
      dispatches: [
        {
          id: "d1",
          attempt: 1,
          agentName: "rd-claude2",
          at: ago(300),
          outcome: "failed",
          reason: "调用超时",
        },
        {
          id: "d2",
          attempt: 2,
          agentName: "rd-claude2",
          at: ago(120),
          outcome: "failed",
          reason: "修好后又出现",
        },
      ],
    }),
    incident({}),
    incident({
      status: "fixing",
      source: "web",
      title: "TypeError: Cannot read properties of null (reading 'scrollTop')",
      count: 4,
      dispatches: [
        { id: "d3", attempt: 1, agentName: "rd-claude4", at: ago(20), outcome: "pending" },
      ],
    }),
    incident({ status: "resolved", title: "RangeError: Invalid time value", count: 5 }),
    incident({
      origin: "external",
      source: "invocation",
      title: "上游模型服务出错（codex）",
      count: 12,
    }),
  ];
  const approvedRule = (id, agentName, minutes, text, reason) => ({
    id,
    roomId: "build",
    agentName,
    text,
    reason,
    status: "approved",
    createdAt: ago(minutes),
    decidedAt: ago(minutes - 5),
  });
  const approved = [
    approvedRule(
      "r1",
      "rd-claude",
      530,
      "交付和 review 代码改动时至少跑一遍 pnpm typecheck（单测不查类型）；改 packages/protocol 的消息字段时，同步改 packages/superhive/src/hive-protocol.ts 里 Bridge 自带的那份类型。",
      "#8556：309a9912 只在 protocol 加了 via.passive，superhive 自带的 hive-protocol.ts 没跟着改。vitest 单测全过，dev 换代却卡在「检查 packages/superhive」，房主进不去。这条规则能防住同类漏改。",
    ),
    approvedRule(
      "r2",
      "rd-claude",
      5800,
      "改网页交互（弹层、下拉、菜单、列表、面板）的交付，必须逐条过 docs/development.md「UI 交互自查清单」（能关上、不乱滚、按真实数据量截图、状态看得清、文字少、浅深两种主题和窄屏、只改要求的地方），写明每条过或不涉及并附截图；review 方逐条核，缺项退回。需求指的是哪块界面不确定时，先截图问人再派活。",
      "2026-11-27 #7010～#7047：状态栏「切换主 Agent」列表展开后关不掉，16 个 Agent 时弹层滚走、底部留空，说明文字堆成三行；返修时我又把「拆开」误解成成员面板，改了不该改的。单测和 lint 都过了，但没人按清单检查交互，也没人用真实数据量和深色主题截图。",
    ),
    approvedRule(
      "r3",
      "rd-claude",
      7200,
      "验证截图优先用仓库自带的隔离无头 Chrome 截图脚本（或 rd 已打开的 Chrome 新标签页），不要用 Ego 浏览器；启动隔离浏览器时预先拒绝通知等权限提示（如 Chrome 的 --deny-permission-prompts 或预置 profile），不要让权限弹窗卡住任务再找人点。",
      "2026-11-26 rd-codex3（#6344）、rd-codex2（#6363、#6488）三次因 Ego 浏览器的通知权限弹窗或截图接口超时卡住、把浏览器交给 rd 点拒绝；rd 在 #6376/#6379 明确说直接用 Chrome、不要用 Ego。",
    ),
    approvedRule(
      "r4",
      "rd-claude",
      7250,
      "处理委派的子任务时，不要只挂 Monitor / 后台监听就结束本轮：本轮结束即视为交付，回执会直接发回委派方。要等测试、构建或服务就绪，用前台命令或 run_in_background 等到结束，拿到结果再写最终回复。",
      "2026-11-26 rd-claude3 的 trigger-process-links 任务回执只有「Three monitors armed… waiting」，代码未提交、结果没回报，任务被当作已完成，只能重新派单收尾。",
    ),
    approvedRule(
      "r5",
      "rd-codex",
      9100,
      '结束进程只结束你自己启动并记下 pid 的那个（kill <pid>）；不要用 pkill -f / killall 按命令行或名字匹配（如 pkill -f "src/index.ts"），这会连带杀掉别人和房主正在用的 Hive Server、Agent。',
      "2026-11-25 rd-codex2 用 pkill -f 清理自己的测试 Server，把房主正在用的 8787 和三个 Agent 一起杀了，房间掉线十几分钟。",
    ),
    approvedRule(
      "r6",
      "rd-claude4",
      9900,
      "回复里引用别人的消息用 #序号，不要整段转述。",
      "11-24 几条交付把上游消息整段抄了一遍，房间里重复内容很多。",
    ),
  ];
  const lessons = [
    {
      id: "l1",
      incidentId: "x1",
      source: "web",
      title: "TypeError: Cannot read properties of null (reading 'scrollTop')",
      symptom: "切换房间时偶发报错，消息列表停在顶部。",
      cause: "卸载后的 effect 仍在读 ref，ref 已经是 null。",
      fix: "effect 清理时取消 requestAnimationFrame，读 ref 前判空。",
      agentName: "rd-claude4",
      commit: "4be1c0de9f8e7d6c",
      verified: true,
      createdAt: ago(2900),
    },
    {
      id: "l2",
      incidentId: "x2",
      source: "server",
      title: "RangeError: Invalid time value",
      symptom: "定时任务列表里 until 为空时整页报错。",
      cause: "new Date(undefined).toISOString() 抛错。",
      fix: "until 没填时不格式化，显示「一直重复」。",
      agentName: "rd-claude2",
      commit: "a91f22b0c3d4e5f6",
      verified: false,
      createdAt: ago(4300),
    },
  ];
  const proposals = [
    {
      id: "p1",
      roomId: "build",
      agentName: "rd-claude2",
      text: "改动 Server 的 WebSocket 事件前，先跑 protocol 和 web 的全量测试",
      reason: "上次只跑了 server 测试，网页收到新事件后报协议校验失败",
      status: "pending",
      createdAt: ago(45),
    },
    ...approved,
  ];
  const empty = new URLSearchParams(location.search).get("incidents") === "empty";
  const data = {
    incidents: empty ? [] : incidents,
    lessons: empty ? [] : lessons,
    proposals: empty ? approved : proposals,
    settings: {
      autoDispatch: false,
      roomId: "build",
      requester: "rd",
      fixer: "rd-claude2",
      reviewer: "rd-claude",
      threshold: 3,
      dailyLimit: 3,
      maxAttempts: 2,
    },
    dispatchedToday: 0,
    protectedPaths: ["apps/server/src/agent-instructions.ts", "apps/server/src/incidents.ts"],
    runningCommit: "1af233a0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6",
  };
  const slow = (minutes, patch) => ({
    id: `slow-${minutes}`,
    at: ago(minutes),
    kind: "git",
    name: "git status",
    durationMs: 4_200,
    ...patch,
  });
  const slowOps = {
    type: "slow-op.snapshot",
    thresholdMs: 3000,
    requestThresholdMs: 5000,
    capacity: 200,
    alertMs: 15_000,
    lockWaitAlertMs: 10_000,
    stallThresholdMs: 500,
    stallAlertMs: 5_000,
    operations: [
      // 主线程卡顿：一条认出了是哪个请求、当时还有定时任务在等，一条没认出在做什么
      slow(1, {
        kind: "stall",
        name: "GET /api/local/worktrees/:roomId",
        durationMs: 2_480,
        during: ["timer checkRoomBranches", "ws message.send"],
        roomId: "build",
      }),
      slow(6, { kind: "stall", name: "unknown", durationMs: 740 }),
      slow(2, {
        kind: "lock",
        name: "worktrees.lock runtimeWorkspaces",
        durationMs: 120,
        waitMs: 25_400,
        source: "POST /api/agent/worktree",
        repo: "/Users/rd/Coding/ai-hive",
      }),
      slow(3, { repo: "/Users/rd/Coding/ai-hive" }),
      slow(9, { name: "git fetch", durationMs: 8_300, failed: true }),
      slow(15, { kind: "request", name: "GET /api/rooms/build/messages", durationMs: 6_100 }),
    ],
  };
  const extraSlowOps = Number(new URLSearchParams(location.search).get("slowOps")) || 0;
  const kinds = [
    { kind: "operation", name: "worktrees.list", source: "GET /api/local/worktrees/:roomId" },
    { kind: "git", name: "git cherry", source: "worktrees.merged" },
    { kind: "request", name: "GET /api/local/worktrees/:roomId", status: 200 },
    { kind: "operation", name: "worktrees.status", failed: true, source: "worktrees.list" },
  ];
  for (let index = 0; index < extraSlowOps; index++) {
    slowOps.operations.push(
      slow(20 + index, {
        ...kinds[index % kinds.length],
        id: `slow-extra-${index}`,
        durationMs: 3_100 + ((index * 977) % 11_000),
        roomId: "build",
      }),
    );
  }
  const NativeWebSocket = window.WebSocket;
  window.WebSocket = class extends NativeWebSocket {
    addEventListener(type, listener, options) {
      if (type !== "message") return super.addEventListener(type, listener, options);
      return super.addEventListener(
        type,
        (event) => {
          const type = JSON.parse(event.data).type;
          // 沙箱 Server 自己推的（空的）慢操作全集和故障单数字换成下面的假数据
          if (type === "slow-op.snapshot" || type === "incidents.changed") return;
          listener.call(this, event);
          if (type !== "room.snapshot") return;
          // 真实 Server 连上时给本机房主页面推的两条
          for (const extra of [slowOps, { type: "incidents.changed", attention: 2 }]) {
            listener.call(this, new MessageEvent("message", { data: JSON.stringify(extra) }));
          }
        },
        options,
      );
    }
  };
  const json = (body) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
  // 派修设置里按房间列 Agent：沙箱里的 Agent 都不在线，换成几个在线、忙、离线的
  const agent = (username, provider, status) => ({
    id: `00000000-0000-4000-9000-${username.length.toString().padStart(12, "0")}`,
    roomId: "build",
    username,
    type: "agent",
    status,
    provider,
    joinedAt: ago(6000),
    lastSeenAt: ago(1),
  });
  const participants = [
    agent("rd-claude", "claude", "online"),
    agent("rd-claude2", "claude", "busy"),
    agent("rd-codex", "codex", "online"),
    agent("glm", "omp", "offline"),
    agent("rd-opencode", "opencode", "offline"),
  ];
  const original = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href).pathname;
    if (url === "/api/local/incidents") return json(data);
    if (url === "/api/local/incidents/settings") {
      Object.assign(data.settings, JSON.parse(init.body ?? "{}"));
      return json(data.settings);
    }
    if (url === "/api/rooms/build/participants") return json({ participants });
    return original(input, init);
  };
})();
