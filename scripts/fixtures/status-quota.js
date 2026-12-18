/* global window, location, URLSearchParams, MessageEvent */
// pnpm preview:sandbox -- node scripts/screenshot.mjs --url {url} --init-script scripts/fixtures/status-quota.js --action click:.status-quota
// 只在截图沙箱的快照里加示例数据。?quota=none 没有接入，few 两个服务，partial 缺周读数，limit 触顶。
(() => {
  const mode = new URLSearchParams(location.search).get("quota");
  const iso = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();
  const primary = (remaining, ago = 1, reset = 83) => ({
    kind: "primary",
    minutes: 300,
    remaining,
    at: iso(-ago),
    resetsAt: iso(reset),
  });
  const weekly = (remaining) => ({
    kind: "secondary",
    minutes: 10080,
    remaining,
    at: iso(-1),
    resetsAt: iso(3530),
  });
  const agents = [
    ["codex", "Codex", "busy", [primary(68), weekly(mode === "limit" ? 0 : 42)]],
    [
      "claude",
      "rd-claude",
      "online",
      [
        primary(8, 2, 46),
        ...(mode === "partial"
          ? []
          : [mode === "limit" ? { ...weekly(undefined), status: "rejected" } : weekly(63)]),
      ],
    ],
    [
      "copilot",
      "rd-copilot",
      "online",
      [{ kind: "premium", remaining: 73, at: iso(-3), resetsAt: iso(19530) }],
    ],
    ["bee", "rd-bee", "busy", [primary(56, 3, 147)]],
    ["gemini", "rd-gemini", "online"],
    ["opencode", "rd-opencode", "busy"],
    ["agy", "rd-agy", "online"],
    ["omp", "rd-omp", "online"],
    ["grok", "Grok", "online"],
    ["dsh", "rd-dsh", "online"],
    [
      "claude",
      "rd-claude-very-long-service-name",
      "busy",
      [
        primary(34, 5),
        { kind: "secondary", minutes: 10080, status: "rejected", at: iso(-5), resetsAt: iso(62) },
      ],
    ],
    ["codex", "codex2", "online", [primary(71, 32), weekly(84)]],
    ["codex", "codex-offline", "offline", [primary(45), weekly(13)]],
    ["codex", "codex3", "online", [primary(9, 90, -2)]],
    ["bee", "rd-bee2", "online"],
    ["kimi", "kimi", "offline"],
    ["qwen", "qwen", "offline"],
  ];
  const NativeWebSocket = window.WebSocket;
  window.WebSocket = class extends NativeWebSocket {
    addEventListener(type, listener, options) {
      if (type !== "message") return super.addEventListener(type, listener, options);
      return super.addEventListener(
        type,
        (event) => {
          const data = JSON.parse(event.data);
          if (data.type !== "room.snapshot" || mode === "none") return listener.call(this, event);
          const roomId = data.self.roomId;
          for (const [i, [provider, username, status, quota]] of agents.entries()) {
            if (["few", "limit", "partial"].includes(mode) && i > 1) break;
            data.participants.push({
              id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
              type: "agent",
              roomId,
              provider,
              username,
              status,
              ...(status === "offline" ? { lastQuota: quota } : { quota }),
              ...(provider === "codex" && status !== "offline"
                ? {
                    quotaRefresh: username === "codex3" ? "failed" : "ready",
                  }
                : {}),
              joinedAt: iso(-360),
              lastSeenAt: iso(-1),
            });
          }
          listener.call(this, new MessageEvent("message", { data: JSON.stringify(data) }));
        },
        options,
      );
    }
  };
})();
