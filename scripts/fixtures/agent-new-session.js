/* global window, location, URL, URLSearchParams, Response, MessageEvent */
// 截图用的测试替身，叠在 scripts/fixtures/local-agents.js 后面：给「换新会话」补上接口和成员里的「已安排」状态。
//   pnpm screenshot --url $SANDBOX_URL --init-script scripts/fixtures/local-agents.js \
//     --init-script scripts/fixtures/agent-new-session.js --action "click:[aria-label='rd-codex 的设置']"
// 地址参数：
//   ?newSessionPending=rd-codex   一开始它就是「已安排换新会话」（成员菜单、设置里都变灰）
//   ?newSessionQueued=1           点「换新会话」回「已安排」，并推一条带 newSessionPending 的成员信息
//   ?newSession=offline|outdated  点了报这两种错（不在线、还是旧版程序）
// 页面里：__newSession.applied('rd-codex') 推一条换好的成员信息（「已安排」清掉）。
(() => {
  const params = new URLSearchParams(location.search);
  let pending = params.get("newSessionPending");
  let participants = [];
  const listeners = new Set();
  const NativeWebSocket = window.WebSocket;
  window.WebSocket = class extends NativeWebSocket {
    addEventListener(type, listener, options) {
      if (type !== "message") return super.addEventListener(type, listener, options);
      const wrapped = (event) => {
        const data = JSON.parse(event.data);
        // 房间快照：记下成员（推成员信息时要原样带上），已安排的那个补上标记
        if (data.type === "room.snapshot") {
          participants = data.participants;
          if (!pending) return listener.call(this, event);
          data.participants = data.participants.map((participant) =>
            participant.username === pending
              ? { ...participant, newSessionPending: true }
              : participant,
          );
          return listener.call(this, new MessageEvent("message", { data: JSON.stringify(data) }));
        }
        listener.call(this, event);
      };
      listeners.add(wrapped);
      return super.addEventListener(type, wrapped, options);
    }
  };
  const push = (data) => {
    const event = new MessageEvent("message", { data: JSON.stringify(data) });
    for (const listener of [...listeners]) listener(event);
  };
  const announce = (username, scheduled) => {
    const participant = participants.find((item) => item.username === username);
    if (!participant) return;
    const next = { ...participant };
    if (scheduled) next.newSessionPending = true;
    else delete next.newSessionPending;
    push({ type: "presence.changed", participant: next });
  };
  window.__newSession = {
    applied: (username) => announce(username, false),
  };
  const original = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href).pathname;
    const method = (init.method ?? "GET").toUpperCase();
    const match = /^\/api\/local\/agents\/([^/]+)\/new-session$/.exec(url);
    if (!match || method !== "POST") return original(input, init);
    const json = (body, status) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    const mode = params.get("newSession");
    if (mode === "offline")
      return json(
        {
          error: "rd-codex 现在不在线，启动它之后再换新会话。",
          code: "AGENT_NEW_SESSION_OFFLINE",
        },
        409,
      );
    if (mode === "outdated")
      return json(
        {
          error: "rd-codex 还在用旧版程序，不认识换新会话：重启它之后再试。",
          code: "AGENT_NEW_SESSION_OUTDATED",
        },
        409,
      );
    const { agents } = await (await original("/api/local/agents")).json();
    const agent = agents.find((item) => item.id === match[1]) ?? agents[0];
    const queued = params.get("newSessionQueued") === "1" || agent.busy === true;
    if (queued) {
      pending = agent.name;
      announce(agent.name, true);
    }
    return json({ agent, queued }, 200);
  };
})();
