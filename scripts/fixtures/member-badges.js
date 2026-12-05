/* global window, MessageEvent */
// 截图用的测试替身：成员栏名字旁的计时和标签挤在一行时谁让位（rd #12741 那张「旧.」）。
//   pnpm screenshot --url {url} --room build --init-script scripts/fixtures/member-badges.js
// 在房间快照里补上几个 Agent 和它们正在跑的调用：
// - rd-claude5：跑了 2 时 48 分，旧版本（截图里那一行）；
// - production-reviewer-nightly：长名字，跑了 11 时 5 分，旧版本 + 工具未连上 + 无沙箱；
// - kimi-k2-code-review：名字稍长、跑了 3 时 12 分、旧版本（计时先让，标签保持全文）；
// - rd-claude3：只有旧版本；rd-claude4：只有计时（37 分）；rd-claude2：都没有；
// - deepseek-reasoner-long-name：长名字、跑了 1 时 2 分、没有标签（看计时让着名字）。
(() => {
  const now = Date.now();
  const iso = (secondsAgo) => new Date(now - secondsAgo * 1000).toISOString();
  const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const agents = [
    { name: "rd-claude5", provider: "claude", runningFor: 2 * 3600 + 48 * 60, outdated: true },
    {
      name: "production-reviewer-nightly",
      provider: "codex",
      runningFor: 11 * 3600 + 5 * 60,
      outdated: true,
      hiveTools: { status: "unavailable" },
      workspace: { cwd: "C:\\code\\proj", noSandbox: true },
    },
    {
      name: "kimi-k2-code-review",
      provider: "codex",
      runningFor: 3 * 3600 + 12 * 60,
      outdated: true,
    },
    { name: "rd-claude3", provider: "claude", outdated: true },
    { name: "rd-claude4", provider: "claude", runningFor: 37 * 60 },
    { name: "rd-claude2", provider: "claude" },
    { name: "deepseek-reasoner-long-name", provider: "codex", runningFor: 3600 + 2 * 60 },
  ];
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
          const members = agents.map((agent, index) => ({
            id: uuid(70_000 + index),
            roomId,
            username: agent.name,
            type: "agent",
            status: agent.runningFor ? "busy" : "online",
            provider: agent.provider,
            persona: "通用协作 Agent",
            joinedAt: iso(86_400),
            lastSeenAt: iso(5),
            ...(agent.outdated ? { outdated: true, version: { package: "0.6.1" } } : {}),
            ...(agent.hiveTools ? { hiveTools: agent.hiveTools } : {}),
            ...(agent.workspace ? { workspace: agent.workspace } : {}),
          }));
          const trigger = (index) => ({
            id: uuid(71_000 + index),
            roomId,
            seq: data.latestSeq + index + 1,
            traceId: uuid(72_000 + index),
            hopCount: 0,
            senderId: data.self.id,
            senderName: data.self.username,
            senderType: "human",
            mentions: [agents[index].name],
            content: `@${agents[index].name} 接着做`,
            createdAt: iso(agents[index].runningFor + 5),
          });
          const running = agents.flatMap((agent, index) => (agent.runningFor ? [index] : []));
          const messages = running.map(trigger);
          data.participants = [...data.participants, ...members];
          data.messages = [...data.messages, ...messages];
          data.latestSeq += agents.length;
          data.invocations = [
            ...(data.invocations ?? []),
            ...running.map((index, n) => ({
              id: uuid(73_000 + index),
              roomId,
              messageId: messages[n].id,
              agentId: members[index].id,
              agentName: agents[index].name,
              requesterId: data.self.id,
              requesterName: data.self.username,
              requesterType: "human",
              status: "running",
              attempts: 1,
              createdAt: iso(agents[index].runningFor + 2),
              updatedAt: iso(5),
              startedAt: iso(agents[index].runningFor),
            })),
          ];
          listener.call(this, new MessageEvent("message", { data: JSON.stringify(data) }));
        },
        options,
      );
    }
  };
})();
