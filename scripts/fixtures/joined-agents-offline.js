/* global window, location, URL, Response, MessageEvent */
// 截图用的测试替身：房主用 hive join 从别的电脑接进来的 Agent 离线了（电脑关机、重启后没连回来）。
//   pnpm screenshot --url {url} --room build --init-script scripts/fixtures/local-agents.js \
//     --init-script scripts/fixtures/joined-agents-offline.js --action side:members --action hover:.member.muted
// 在房间快照里补上一个在线、两个离线（其中一个名字很长）的命令接入 Agent，并替换它们的设置接口
// （/api/local/rooms/:id/remote-agents/:name），右键成员行选「设置…」能看到离线时的说明。
// 要放在 local-agents.js 后面：那个替身让页面以为开在 Server 所在电脑上，这些 Agent 都不是本机的。
(() => {
  const now = Date.now();
  const iso = (secondsAgo) => new Date(now - secondsAgo * 1000).toISOString();
  const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const joined = [
    { name: "mac-claude", provider: "claude", status: "offline", lastSeen: 9 * 3600 },
    {
      name: "zhangsan-macbook-pro-codex-review",
      provider: "codex",
      status: "offline",
      lastSeen: 2 * 86_400,
    },
    { name: "win-codex", provider: "codex", status: "online", lastSeen: 3 },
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
          data.participants = [
            ...data.participants,
            ...joined.map((agent, index) => ({
              id: uuid(80_000 + index),
              roomId,
              username: agent.name,
              type: "agent",
              status: agent.status,
              provider: agent.provider,
              persona: "通用协作 Agent",
              joinedAt: iso(7 * 86_400),
              lastSeenAt: iso(agent.lastSeen),
            })),
          ];
          listener.call(this, new MessageEvent("message", { data: JSON.stringify(data) }));
        },
        options,
      );
    }
  };
  const json = (body, status = 200) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    );
  const original = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href).pathname;
    const match = /^\/api\/local\/rooms\/[^/]+\/remote-agents\/([^/]+)(\/models)?$/.exec(url);
    const agent = match && joined.find((item) => item.name === decodeURIComponent(match[1]));
    if (agent && match[2]) return json({ error: "它不在线" }, 409);
    if (agent) {
      return json({
        name: agent.name,
        provider: agent.provider,
        online: agent.status !== "offline",
        supported: true,
        version: "0.8.1",
        settings: { model: null, effort: null },
      });
    }
    return original(input, init);
  };
})();
