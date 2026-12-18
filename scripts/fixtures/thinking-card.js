/* global window, document, location, URLSearchParams, MessageEvent, setTimeout */
// 截图用的测试替身：对话流里执行中的过程卡。沙箱里没有在跑的 Agent，这里在 build 房间的快照里塞进两个
// 执行中的调用，再按 Server 重连时的做法推来它们的执行过程（invocation.trace）：
//   pnpm screenshot --url {url} --room build --init-script scripts/fixtures/thinking-card.js
// - rd-claude4：跑了 51 分钟，十几步（读文件、带长路径的命令、几段思考和中途的话），最后一条命令 12 秒前
//   已经结束、下一步还没开始——两步之间，卡片标题是「思考中」，时间线最底下一行思考中；
// - rd-claude2：较早开始，正在跑一条命令（有进行中的步骤），默认只留一行。
// 地址加 ?idle=running 让 rd-claude4 的最后一条命令还在跑（看有进行中的步骤时的样子），
// ?idle=thinking 换成正在思考（报了思考事件）。
(() => {
  const params = new URLSearchParams(location.search);
  const variant = params.get("idle") ?? "idle";
  const now = Date.now();
  const iso = (secondsAgo) => new Date(now - secondsAgo * 1000).toISOString();
  const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const agents = ["rd-claude", "rd-claude2", "rd-claude4"];

  const pi =
    "node_modules/.pnpm/@earendil-works+pi-coding-agent@1.8.0_@modelcontextprotocol+sdk@1.24.3_zod@3.25.76/node_modules/@earendil-works/pi-coding-agent/dist";
  const cd = `cd ~/Coding/ai-hive-wt/rd-claude4-bee-user-mcp; P=${pi};`;
  const tool = (id, kind, summary, from, to, name) => ({
    id,
    kind: "tool",
    tool: kind,
    name,
    summary,
    status: to === undefined ? "running" : "ok",
    startedAt: iso(from),
    ...(to === undefined ? {} : { endedAt: iso(to) }),
  });
  const said = (id, kind, text, from, to = from) => ({
    id,
    kind,
    text,
    ...(kind === "thinking" ? { status: "ok" } : {}),
    startedAt: iso(from),
    endedAt: iso(to),
  });
  const last =
    variant === "running"
      ? tool("c9", "command", `${cd} sed -n 380,460p $P/main.js`, 9, undefined, "Bash")
      : variant === "thinking"
        ? { id: "k9", kind: "thinking", status: "running", startedAt: iso(6) }
        : tool("c9", "command", `${cd} sed -n 380,460p $P/main.js`, 13, 12, "Bash");
  const claude4Steps = [
    said(
      "k1",
      "thinking",
      "先读一下 pi 的 SDK 入口，看 createAgentSession 和 CLI 的 main.js 分别怎么装配资源加载器、扩展和 MCP。",
      300,
      296,
    ),
    tool("r1", "read", "packages/superhive/src/pi-client.ts", 295, 294, "Read"),
    tool("r2", "read", "packages/superhive/src/pi-runtime.ts", 294, 293, "Read"),
    tool("r3", "read", `${pi}/core/sdk.js`, 293, 292, "Read"),
    tool(
      "c1",
      "command",
      `${cd} grep -n "createAgentSessionServices" $P/core/*.js | head -40`,
      280,
      279,
      "Bash",
    ),
    tool(
      "c2",
      "command",
      `${cd} sed -n 1,120p $P/core/agent-session-services.js`,
      279,
      279,
      "Bash",
    ),
    said(
      "k2",
      "thinking",
      "I need to check whether extensions' pending provider registrations get properly wired into the model runtime if I use my own DefaultResourceLoader and createAgentSession setup, and whether the shared ensureRuntime pattern accounts for those registrations correctly.",
      278,
      250,
    ),
    said(
      "k3",
      "thinking",
      "createAgentSessionServices seems promising since it accepts the modelRuntime directly and handles provider registrations, virtual models, and refresh, along with resourceLoaderOptions and settingsManager.",
      249,
      232,
    ),
    tool("c3", "command", `${cd} grep -n "registerProvider" $P/core/*.js`, 200, 200, "Bash"),
    tool("c4", "command", `${cd} sed -n 210,290p $P/core/model-runtime.js`, 199, 199, "Bash"),
    said(
      "t1",
      "text",
      "Since createAgentSession skips pending provider registrations, I should use createAgentSessionServices plus createAgentSessionFromServices instead, matching what the CLI likely does. Let me check main.js to confirm how it sets up services and handles trust.",
      180,
    ),
    { id: "k4", kind: "thinking", status: "ok", startedAt: iso(170), endedAt: iso(145) },
    tool("s1", "search", "defaultProjectTrust", 144, 143, "Grep"),
    tool("c5", "command", `${cd} grep -n "projectTrust\\|trust.json" $P/main.js`, 140, 140, "Bash"),
    last,
  ];
  const claude2Steps = [
    tool("a1", "read", "apps/server/src/im/im-hub.ts", 190, 189, "Read"),
    tool("a2", "write", "apps/server/src/im/im-hub.ts", 150, 149, "Edit"),
    said("a3", "text", "改好了，跑一遍 IM 相关的测试。", 60),
    tool("a4", "command", "pnpm --filter @superhive/server test im", 41, undefined, "Bash"),
  ];

  const messages = [
    {
      sender: "rd-claude",
      mentions: ["rd-claude4"],
      content:
        "@rd-claude4 给内置 Bee 放开「用户自己装的」第三方 MCP 和 pi 扩展（rd #11443 问为什么 Bee 用不了第三方 MCP、插件）。背景（我已查过）：现在只给了它 Hive 自己那个 MCP，扩展整个关掉了……",
      secondsAgo: 51 * 60 + 40,
    },
    {
      sender: "rd",
      mentions: ["rd-claude2"],
      content: "@rd-claude2 委派出去再回来的最终汇报没推到飞书，查一下",
      secondsAgo: 4 * 60,
    },
  ];
  const invocations = [
    {
      agent: "rd-claude4",
      message: 0,
      startedAgo: 51 * 60 + 32,
      steps: claude4Steps,
      requester: "rd-claude",
    },
    { agent: "rd-claude2", message: 1, startedAgo: 200, steps: claude2Steps, requester: "rd" },
  ];

  // 对话流渲染在 shadow DOM 里，截图脚本的 click: 找不到：用 eval:__thinkingCard.view('full') 切 rd-claude4 那张卡的显示档位
  const roots = () => [
    document,
    ...[...document.querySelectorAll("*")].flatMap((element) =>
      element.shadowRoot ? [element.shadowRoot] : [],
    ),
  ];
  window.__thinkingCard = {
    find: (selector) => roots().flatMap((root) => [...root.querySelectorAll(selector)]),
    view(detail, agent = "rd-claude4") {
      const label = { line: "一行", recent: "最近", full: "全部" }[detail] ?? detail;
      const card = this.find(".thinking-card").find((item) =>
        item.querySelector(".message-sender")?.textContent?.includes(agent),
      );
      const toggle = card?.querySelector(".thinking-card-toggle");
      const english = { 一行: "Line", 最近: "Recent", 全部: "All" }[label];
      const choose = () => {
        [...(card?.querySelectorAll(".thinking-card-detail button") ?? [])]
          .find((button) => [label, english].includes(button.textContent?.trim()))
          ?.click();
      };
      if (toggle && label === "一行") {
        if (toggle.getAttribute("aria-expanded") === "true") toggle.click();
      } else if (toggle?.getAttribute("aria-expanded") === "false") {
        toggle.click();
        window.requestAnimationFrame(choose);
      } else choose();
    },
  };

  const NativeWebSocket = window.WebSocket;
  window.WebSocket = class extends NativeWebSocket {
    addEventListener(type, listener, options) {
      if (type !== "message") return super.addEventListener(type, listener, options);
      return super.addEventListener(
        type,
        (event) => {
          const data = JSON.parse(event.data);
          if (data.type !== "room.snapshot" || data.self?.roomId !== "build")
            return listener.call(this, event);
          const self = data.self;
          const extra = agents
            .filter((name) => !data.participants.some((item) => item.username === name))
            .map((username, index) => ({
              id: uuid(40_000 + index),
              roomId: "build",
              username,
              type: "agent",
              status: username === "rd-claude" ? "online" : "busy",
              provider: "claude",
              joinedAt: iso(36_000),
              lastSeenAt: iso(5),
            }));
          data.participants = [...data.participants, ...extra];
          const idOf = (name) =>
            name === "rd"
              ? self.id
              : (data.participants.find((item) => item.username === name)?.id ?? uuid(1));
          const base = data.latestSeq;
          const built = messages.map((item, index) => ({
            id: uuid(20_000 + index),
            roomId: "build",
            seq: base + index + 1,
            traceId: uuid(30_000 + index),
            hopCount: 0,
            senderId: idOf(item.sender),
            senderName: item.sender === "rd" ? self.username : item.sender,
            senderType: item.sender === "rd" ? "human" : "agent",
            mentions: item.mentions,
            content: item.content,
            createdAt: iso(item.secondsAgo),
          }));
          data.messages = [...data.messages, ...built];
          data.latestSeq = base + built.length;
          const live = invocations.map((item, index) => ({
            id: uuid(50_000 + index),
            roomId: "build",
            messageId: built[item.message].id,
            agentId: idOf(item.agent),
            agentName: item.agent,
            requesterId: idOf(item.requester),
            requesterName: item.requester === "rd" ? self.username : item.requester,
            requesterType: item.requester === "rd" ? "human" : "agent",
            status: "running",
            attempts: 1,
            createdAt: iso(item.startedAgo + 2),
            updatedAt: iso(5),
            startedAt: iso(item.startedAgo),
          }));
          data.invocations = [...(data.invocations ?? []), ...live];
          listener.call(this, new MessageEvent("message", { data: JSON.stringify(data) }));
          // 快照里不带执行过程：Server 在快照之后按调用补推
          setTimeout(() => {
            invocations.forEach((item, index) =>
              listener.call(
                this,
                new MessageEvent("message", {
                  data: JSON.stringify({
                    type: "invocation.trace",
                    roomId: "build",
                    invocationId: live[index].id,
                    steps: item.steps,
                  }),
                }),
              ),
            );
          }, 50);
        },
        options,
      );
    }
  };
})();
