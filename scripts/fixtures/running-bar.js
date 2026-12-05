/* global window, document, location, URLSearchParams, MessageEvent, setTimeout */
// 截图用的测试替身：好几个 Agent 同时在跑时，对话流底部只留一排小胶囊，过程卡挂在各自触发消息下面。
// 沙箱里没有在跑的 Agent，这里在 build 房间的快照里塞进 rd #12503 截图里那种场面：
//   pnpm screenshot --url {url} --room build --init-script scripts/fixtures/running-bar.js
// - rd-claude5、rd-claude4：各跑了 36 分钟，思考中；
// - rd-claude：跑了 11 分钟，正在跑一条 git push；
// - rd-claude3：把 #a、#b 两条合在一轮里做，跑了 10 分钟；
// - rd-claude2：这一轮已经结束、停下在等 rd 回答一个提问；
// 触发消息之后大家还在接着聊（几条人和 Agent 的消息），过程卡夹在中间。
// 看点成员跳过去以后的高亮：--action "eval:__runningBar.clickMember('rd-claude2')" --settle 300
// 地址加 ?many=1 一共 16 个 Agent：再多 10 个在跑的（有一个名字很长），加一个中途中断、等你决定的 rd-claude6，
// 看输入框上方的胶囊只占一行、其余收进「+N」，等你回答、等你决定的排最前不收进去；成员栏挤不挤。
// 点开「+N」：--action "click:ul .typing-more"；往上翻一段看胶囊还在：--action "eval:__runningBar.scrollUp(1200)"
(() => {
  const many = new URLSearchParams(location.search).has("many");
  const now = Date.now();
  const iso = (secondsAgo) => new Date(now - secondsAgo * 1000).toISOString();
  const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const extraAgents = many
    ? [
        "glm3",
        "Mimo",
        "Gemini",
        "Grok",
        "kimi",
        "Deepseek",
        "Codex",
        "rd-bee",
        "rd-bee2",
        "a-very-long-agent-name-for-layout-check",
      ]
    : [];
  // 中途中断、等房主点「继续」的（只在 ?many=1 里）：这一轮已经结束，在线不忙
  const deciders = many ? ["rd-claude6"] : [];
  const agents = [
    "rd-claude",
    "rd-claude2",
    "rd-claude3",
    "rd-claude4",
    "rd-claude5",
    ...extraAgents,
    ...deciders,
  ];
  const idle = new Set(["rd-claude2", ...deciders]);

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
  const thinkingNow = (id, from) => ({
    id,
    kind: "thinking",
    status: "running",
    startedAt: iso(from),
  });

  // 触发消息和之后接着聊的消息，按时间先后
  const messages = [
    {
      key: "env",
      sender: "rd-claude",
      mentions: ["rd-claude5"],
      content:
        "@rd-claude5 修本机 Agent 拉起时的环境变量卫生：清父会话印记、关 CLI 中途自更新、root 下 Claude 完全访问",
      secondsAgo: 36 * 60 + 40,
    },
    {
      key: "detect",
      sender: "rd-claude",
      mentions: ["rd-claude4"],
      content:
        "@rd-claude4 改本机 Agent CLI 的检测：nvm 先用 default 版本、区分没装和跑不起来、--version 限并发",
      secondsAgo: 36 * 60 + 25,
    },
    {
      key: "ask",
      sender: "rd",
      mentions: ["rd-claude2"],
      content: "@rd-claude2 委派出去再回来的最终汇报没推到飞书，查一下",
      secondsAgo: 25 * 60,
    },
    {
      key: "question",
      sender: "rd-claude2",
      mentions: ["rd"],
      kind: "question",
      parent: "ask",
      content: "@rd ❓ 飞书群那边要不要把子任务的回执也推过去？现在只推最终汇报。",
      secondsAgo: 20 * 60,
    },
    {
      key: "push",
      sender: "rd",
      mentions: ["rd-claude"],
      content: "@rd-claude 合完推一下 main",
      secondsAgo: 11 * 60 + 30,
    },
    {
      key: "telemetry",
      sender: "rd-claude",
      mentions: ["rd-claude3"],
      content: "@rd-claude3 埋点按 review 改完重交",
      secondsAgo: 11 * 60,
    },
    {
      key: "docs",
      sender: "rd-claude",
      mentions: ["rd-claude3"],
      content: "@rd-claude3 文档站访问统计变基到最新 main 再交",
      secondsAgo: 10 * 60 + 55,
    },
    {
      key: "chat1",
      sender: "rd",
      mentions: [],
      content: "这些都固定在底部是否合理？我理解底部只需要留小的就行吧？",
      secondsAgo: 6 * 60,
    },
    {
      key: "chat2",
      sender: "rd-claude6",
      mentions: [],
      content: "收到，底部只留小胶囊，过程卡挂回各自的触发消息下面。",
      secondsAgo: 5 * 60,
    },
    {
      key: "chat3",
      sender: "rd",
      mentions: [],
      content: "好，右侧成员名旁边顺便显示执行了多久",
      secondsAgo: 2 * 60,
    },
  ];
  const invocations = [
    {
      agent: "rd-claude5",
      message: "env",
      requester: "rd-claude",
      startedAgo: 36 * 60 + 33,
      steps: [
        tool("e1", "read", "packages/superhive/src/stream-command-runner.ts", 2100, 2099, "Read"),
        said(
          "e2",
          "text",
          "名单就用 Orca 那 23 个，两个包各放一份 `agent-session-env.ts`，测试核对两份一致。",
          900,
        ),
        tool("e3", "write", "apps/server/src/agent-session-env.ts", 600, 599, "Edit"),
        thinkingNow("e4", 40),
      ],
    },
    {
      agent: "rd-claude4",
      message: "detect",
      requester: "rd-claude",
      startedAgo: 36 * 60 + 18,
      steps: [
        tool("d1", "read", "apps/server/src/agent-clis.ts", 2000, 1999, "Read"),
        said("d2", "text", "先把 nvm 的 default 版本放到 PATH 最前面，再区分没装和跑不起来。", 700),
        thinkingNow("d3", 25),
      ],
    },
    {
      agent: "rd-claude",
      message: "push",
      requester: "rd",
      startedAgo: 11 * 60 + 15,
      steps: [
        tool(
          "p1",
          "command",
          "git fetch origin && git log --oneline -3 origin/main",
          600,
          598,
          "Bash",
        ),
        said("p2", "text", "快进合入了，推送一下。", 30),
        tool(
          "p3",
          "command",
          "for i in 1 2 3; do git push origin main 2>&1 | tail -3 && break; sleep 5; done",
          12,
          undefined,
          "Bash",
        ),
      ],
    },
    {
      agent: "rd-claude3",
      message: "telemetry",
      requester: "rd-claude",
      startedAgo: 10 * 60 + 46,
      steps: [
        said("t1", "text", "两条一起做：先变基文档统计，再把埋点叠上去。", 600),
        tool(
          "t2",
          "command",
          "cd ~/Coding/ai-hive-wt/rd-claude3-telemetry-visible-usage && git rebase origin/main",
          20,
          undefined,
          "Bash",
        ),
      ],
    },
    {
      agent: "rd-claude3",
      message: "docs",
      requester: "rd-claude",
      startedAgo: 10 * 60 + 46,
      steps: [],
    },
    {
      agent: "rd-claude2",
      message: "ask",
      requester: "rd",
      startedAgo: 24 * 60,
      status: "waiting_human",
      finishedAgo: 20 * 60,
      question: "question",
      steps: [],
    },
  ];

  extraAgents.forEach((agent, index) => {
    messages.push({
      key: `extra-${index}`,
      sender: "rd",
      mentions: [agent],
      content: `@${agent} 顺手看一下第 ${index + 1} 件事`,
      secondsAgo: 9 * 60 - index * 20,
    });
    invocations.push({
      agent,
      message: `extra-${index}`,
      requester: "rd",
      startedAgo: 9 * 60 - index * 20 - 5,
      steps: [thinkingNow(`x${index}`, 10)],
    });
  });
  deciders.forEach((agent) => {
    messages.push({
      key: `decide-${agent}`,
      sender: "rd",
      mentions: [agent],
      content: `@${agent} 飞书群闲聊折叠成一行`,
      secondsAgo: 15 * 60,
    });
    invocations.push({
      agent,
      message: `decide-${agent}`,
      requester: "rd",
      startedAgo: 14 * 60,
      status: "timed_out",
      finishedAgo: 3 * 60,
      detailText: { key: "bridge.crashedMidTurn" },
      steps: [],
    });
  });
  messages.sort((a, b) => b.secondsAgo - a.secondsAgo);

  const roots = () => [
    document,
    ...[...document.querySelectorAll("*")].flatMap((element) =>
      element.shadowRoot ? [element.shadowRoot] : [],
    ),
  ];
  window.__runningBar = {
    find: (selector) => roots().flatMap((root) => [...root.querySelectorAll(selector)]),
    /** 点右侧成员列表里的某个 Agent */
    clickMember(name) {
      const row = [...document.querySelectorAll(".member-list .member")].find(
        (item) => item.querySelector(".member-name")?.textContent === name,
      );
      row?.click();
      return Boolean(row);
    },
    /** 滚到对话流最底下 */
    toBottom() {
      const list = document.querySelector(".message-list");
      if (list) list.scrollTop = list.scrollHeight;
    },
    /** 从最底下往上翻 px 像素 */
    scrollUp(px) {
      const list = document.querySelector(".message-list");
      if (list) list.scrollTop = list.scrollHeight - list.clientHeight - px;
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
          // 这几个 Agent 在快照里没有的补上；有的改成忙碌（等你回答的那个这一轮已经停下，在线）
          const existing = new Set(data.participants.map((item) => item.username));
          data.participants = [
            ...data.participants.map((item) =>
              agents.includes(item.username)
                ? {
                    ...item,
                    status: idle.has(item.username) ? "online" : "busy",
                  }
                : item,
            ),
            ...agents
              .filter((name) => !existing.has(name))
              .map((username, index) => ({
                id: uuid(40_000 + index),
                roomId: "build",
                username,
                type: "agent",
                status: idle.has(username) ? "online" : "busy",
                provider: "claude",
                joinedAt: iso(36_000),
                lastSeenAt: iso(5),
              })),
          ];
          const idOf = (name) =>
            name === "rd"
              ? self.id
              : (data.participants.find((item) => item.username === name)?.id ?? uuid(1));
          const base = data.latestSeq;
          const built = new Map();
          messages.forEach((item, index) => {
            built.set(item.key, {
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
              ...(item.kind ? { kind: item.kind } : {}),
            });
          });
          for (const item of messages) {
            if (item.parent) built.get(item.key).parentMessageId = built.get(item.parent).id;
          }
          data.messages = [...data.messages, ...built.values()];
          data.latestSeq = base + built.size;
          const live = invocations.map((item, index) => {
            const question = item.question ? built.get(item.question) : undefined;
            return {
              id: uuid(50_000 + index),
              roomId: "build",
              messageId: built.get(item.message).id,
              agentId: idOf(item.agent),
              agentName: item.agent,
              requesterId: idOf(item.requester),
              requesterName: item.requester === "rd" ? self.username : item.requester,
              requesterType: item.requester === "rd" ? "human" : "agent",
              ...(item.requester === "rd"
                ? { onBehalfOf: { id: self.id, name: self.username } }
                : {}),
              status: item.status ?? "running",
              attempts: 1,
              createdAt: iso(item.startedAgo + 2),
              updatedAt: iso(item.finishedAgo ?? 5),
              startedAt: iso(item.startedAgo),
              ...(item.finishedAgo ? { finishedAt: iso(item.finishedAgo) } : {}),
              ...(question ? { questionMessageId: question.id, questionSeq: question.seq } : {}),
              ...(item.detailText ? { detailText: item.detailText } : {}),
            };
          });
          data.invocations = [...(data.invocations ?? []), ...live];
          listener.call(this, new MessageEvent("message", { data: JSON.stringify(data) }));
          // 快照里不带执行过程：Server 在快照之后按调用补推
          setTimeout(() => {
            invocations.forEach((item, index) => {
              if (!item.steps.length) return;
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
              );
            });
          }, 50);
        },
        options,
      );
    }
  };
})();
