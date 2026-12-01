/* global window, location, URL, Response, MessageEvent */
// 截图用的测试替身：调用失败、重试中时的「这是什么问题」说明和「反馈这个问题」。
// 沙箱里不起本机 Agent：这里假装页面开在 Server 所在电脑上，房间里有两条造的调用——
//   rd-opencode：OpenCode 太旧，不认 acp 的 --cwd，连续失败 3 次（rd #9053 用户反馈里的原话）；
//   rd-claude：连不上 api.anthropic.com（DNS），第 1 次失败后在等自动重试。
// 同时给出 OpenCode 可升级（1.0.3 → 1.19.6）、rd-opencode 的日志、/api/feedback/diagnostics 的最近失败。
//   pnpm preview:sandbox -- node scripts/screenshot.mjs --url {url} \
//     --init-script scripts/fixtures/feedback-diagnostics.js \
//     --action "eval:[...document.querySelectorAll('*')].map((el) => el.shadowRoot
//       ?.querySelector('.invocation-chip.failed .invocation-summary')).find(Boolean).click()"
// 消息列表渲染在 shadow DOM 里，截图脚本自带的 click:<选择器> 选不到状态条，要像上面这样穿进去点。
(() => {
  const now = Date.now();
  const iso = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
  const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const json = (body, status = 200) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    );
  const OPENCODE_ERROR =
    "连续失败 3 次：OpenCode 意外退出（code=1）：ERROR Unrecognized flag: --cwd in command opencode acp";
  const DNS_ERROR = "Claude Code 中途退出：API Error: getaddrinfo ENOTFOUND api.anthropic.com。";
  const version = { package: "0.6.0", commit: "d1e0499a4d97392f4ded562a230bfb212d5c29de" };
  const localAgent = (n, name, provider, extra = {}) => ({
    id: uuid(100 + n),
    provider,
    name,
    access: "full",
    cwd: "/Users/rd/Coding/ai-hive",
    model: null,
    status: "running",
    pid: 4000 + n,
    startedAt: iso(30),
    lastExitCode: null,
    lastError: null,
    restarts: 0,
    createdAt: iso(600),
    mcpDisabled: [],
    autoSteer: false,
    busy: false,
    version,
    ...extra,
  });
  const agents = [
    localAgent(1, "rd-opencode", "opencode"),
    localAgent(2, "rd-claude", "claude", { busy: true }),
  ];
  const members = agents.map((agent, index) => ({
    id: uuid(200 + index),
    username: agent.name,
    type: "agent",
    status: agent.busy ? "busy" : "online",
    provider: agent.provider,
    persona: "通用协作 Agent",
    joinedAt: iso(30),
    lastSeenAt: iso(0),
    version,
  }));
  const memberId = (name) => members.find((member) => member.username === name).id;

  let seq = 9_050;
  const message = (roomId, content, minutesAgo) => ({
    id: uuid(300 + seq),
    roomId,
    seq: ++seq,
    senderId: uuid(1),
    senderName: "rd",
    senderType: "human",
    content,
    mentions: [],
    createdAt: iso(minutesAgo),
  });
  const scene = (roomId) => {
    const first = message(roomId, "@rd-opencode 帮我看看登录页为什么白屏", 6);
    const second = message(roomId, "@rd-claude 顺便把 README 里的安装步骤更新一下", 2);
    const failed = {
      id: uuid(401),
      roomId,
      messageId: first.id,
      agentId: memberId("rd-opencode"),
      agentName: "rd-opencode",
      requesterName: "rd",
      requesterType: "human",
      status: "failed",
      attempts: 3,
      detail: OPENCODE_ERROR,
      createdAt: iso(6),
      startedAt: iso(6),
      updatedAt: iso(5),
      finishedAt: iso(5),
    };
    const retrying = {
      id: uuid(402),
      roomId,
      messageId: second.id,
      agentId: memberId("rd-claude"),
      agentName: "rd-claude",
      requesterName: "rd",
      requesterType: "human",
      status: "running",
      attempts: 2,
      failure: "network",
      progress: "第 1 次尝试失败，稍后自动重试",
      detail: DNS_ERROR,
      createdAt: iso(2),
      startedAt: iso(2),
      receivedAt: iso(2),
      updatedAt: iso(0.2),
    };
    return { messages: [first, second], invocations: [failed, retrying] };
  };
  let current;

  const NativeWebSocket = window.WebSocket;
  window.WebSocket = class extends NativeWebSocket {
    addEventListener(type, listener, options) {
      if (type !== "message") return super.addEventListener(type, listener, options);
      return super.addEventListener(
        type,
        (event) => {
          const data = JSON.parse(event.data);
          if (data.type !== "room.snapshot") return listener.call(this, event);
          const roomId = data.self.roomId;
          current = scene(roomId);
          data.participants = [
            ...data.participants.filter((participant) => participant.type !== "agent"),
            ...members.map((member) => ({ ...member, roomId })),
          ];
          data.messages = [...(data.messages ?? []), ...current.messages];
          data.invocations = [...(data.invocations ?? []), ...current.invocations];
          if (typeof data.latestSeq === "number") data.latestSeq = seq;
          listener.call(this, new MessageEvent("message", { data: JSON.stringify(data) }));
        },
        options,
      );
    }
  };

  const nvm = "/Users/rd/.nvm/versions/node/v22.12.0/bin";
  const tools = [
    {
      tool: "opencode",
      name: "OpenCode",
      package: "opencode-ai",
      status: "ok",
      version: "1.0.3",
      latest: "1.19.6",
      updateAvailable: true,
      conflict: false,
      plan: { kind: "anchored", command: "'/Users/rd/.opencode/bin/opencode' upgrade" },
      installations: [
        {
          path: "/Users/rd/.opencode/bin/opencode",
          realPath: "/Users/rd/.opencode/bin/opencode",
          version: "1.0.3",
          runnable: true,
          source: "native",
          pathDefault: true,
        },
      ],
      agents: [{ id: agents[0].id, name: "rd-opencode", status: "running" }],
    },
    {
      tool: "claude",
      name: "Claude Code",
      package: "@anthropic-ai/claude-code",
      status: "ok",
      version: "2.1.341",
      latest: "2.1.341",
      updateAvailable: false,
      conflict: false,
      plan: { kind: "anchored", command: "'/Users/rd/.local/bin/claude' update" },
      installations: [
        {
          path: "/Users/rd/.local/bin/claude",
          realPath: "/Users/rd/.local/share/claude/versions/2.1.341",
          version: "2.1.341",
          runnable: true,
          source: "native",
          pathDefault: true,
        },
      ],
      agents: [{ id: agents[1].id, name: "rd-claude", status: "running" }],
    },
    {
      tool: "codex",
      name: "Codex",
      package: "@openai/codex",
      status: "ok",
      version: "0.171.0",
      latest: "0.171.0",
      updateAvailable: false,
      conflict: false,
      installations: [
        {
          path: `${nvm}/codex`,
          realPath: `${nvm}/../lib/node_modules/@openai/codex/bin/codex.js`,
          version: "0.171.0",
          runnable: true,
          source: "nvm",
          pathDefault: true,
        },
      ],
      agents: [],
    },
  ];
  // 和 Bridge 真实写的一样：OpenCode 的 stderr 原样进日志，每次失败一行「处理 @mention 失败」
  const exit =
    "OpenCode 意外退出（code=1）：ERROR Unrecognized flag: --cwd in command opencode acp";
  const attempt = () => [
    "Usage: opencode acp [options]",
    "Options:",
    "  --port      port to listen on",
    "  --hostname  hostname to listen on",
    "ERROR Unrecognized flag: --cwd in command opencode acp",
    `[hive] 处理 @mention 失败：${exit}`,
  ];
  const logs = [
    "[hive] 已加入 #build，公共消息最新 seq=9050",
    ...attempt(),
    ...attempt(),
    ...attempt(),
    "[hive] #9051 连续失败 3 次，已标记为失败，可在界面中重试。",
  ];

  const original = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    const path = new URL(typeof input === "string" ? input : input.url, location.href).pathname;
    const method = (init.method ?? "GET").toUpperCase();
    if (path === "/api/local/session")
      return json({ enabled: true, mode: "local", ownerToken: "fixture", hostLabel: "sandbox" });
    if (path === "/api/local/agents" && method === "GET")
      return json({ agents, autoUpdate: true, currentVersion: version });
    if (path === "/api/local/owner-devices") return json({ devices: [] });
    if (path === "/api/local/host-approvers") return json({ approvers: [] });
    if (path === "/api/local/agent-clis" && method === "GET")
      return json({ tools, job: null, jobs: [] });
    if (path === "/api/local/agent-clis/current") return json({ job: null, jobs: [] });
    if (/^\/api\/local\/agents\/[^/]+\/logs$/.test(path)) return json({ lines: logs });
    if (path === "/api/feedback/diagnostics") {
      return json({
        host: { platform: "darwin", arch: "arm64", release: "25.1.0", node: "v22.12.0" },
        failures: [
          {
            at: iso(5),
            agentName: "rd-opencode",
            provider: "opencode",
            status: "failed",
            attempts: 3,
            detail: OPENCODE_ERROR,
          },
          {
            at: iso(80),
            agentName: "glm2",
            provider: "omp",
            model: "glm-4.6",
            status: "failed",
            attempts: 1,
            failure: "quota",
            detail: "429 insufficient_quota: You exceeded your current quota",
          },
        ],
      });
    }
    if (path === "/api/invocations" && current) {
      return json({
        invocations: current.invocations,
        messages: current.messages,
        onlineInvocationIds: current.invocations.map((item) => item.id),
      });
    }
    return original(input, init);
  };
})();
