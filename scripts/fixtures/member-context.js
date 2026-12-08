/* global window, MessageEvent */
// 截图用的测试替身：成员栏名字旁的上下文和缓存（rd #14411：缓存过期后不再写「缓存已过期」）。
//   pnpm screenshot --url {url} --init-script scripts/fixtures/member-context.js --action side:members
// 在房间快照里补上几个 Agent，各自的上下文和缓存状态不同：
// - rd-claude：121k/400k，缓存还剩 46 分（1 小时有效期）；
// - rd-claude2：缓存只剩 1 分，照常显示、不变橙；
// - rd-claude3：缓存过期 12 分、没到阈值：改前「缓存已过期」变橙，改后只剩上下文；
// - rd-claude4：缓存过期 + 快到压缩阈值：只有上下文那段变橙；
// - rd-claude5：运行时没报缓存有效期，只有上下文；
// - kimi-k2：模型上下文（200k）比阈值小，180k/200k 变橙，缓存还剩 30 分；
// - deepseek-reasoner-long-name：长名字、到阈值、缓存还剩 59 分，看一行放不放得下。
(() => {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const HOUR = 3_600_000;
  const FIVE_MINUTES = 300_000;
  const agents = [
    { name: "rd-claude", tokens: 121_010, cacheMinutes: 47, ttl: HOUR },
    { name: "rd-claude2", tokens: 313_000, cacheMinutes: 2, ttl: FIVE_MINUTES },
    { name: "rd-claude3", tokens: 278_000, cacheMinutes: -12, ttl: FIVE_MINUTES },
    { name: "rd-claude4", tokens: 335_000, cacheMinutes: -12, ttl: FIVE_MINUTES },
    { name: "rd-claude5", tokens: 180_000 },
    {
      name: "kimi-k2",
      tokens: 180_000,
      cacheMinutes: 31,
      ttl: FIVE_MINUTES,
      contextWindow: 200_000,
    },
    {
      name: "deepseek-reasoner-long-name",
      tokens: 398_000,
      cacheMinutes: 60,
      ttl: HOUR,
    },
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
          const members = agents.map((agent, index) => {
            const expiresAt =
              agent.cacheMinutes === undefined ? undefined : now + agent.cacheMinutes * 60_000;
            return {
              id: uuid(80_000 + index),
              roomId,
              username: agent.name,
              type: "agent",
              status: "online",
              provider: "claude",
              persona: "通用协作 Agent",
              joinedAt: iso(now - 86_400_000),
              lastSeenAt: iso(now - 5_000),
              context: {
                contextTokens: agent.tokens,
                compactWindow: 400_000,
                contextWindow: agent.contextWindow ?? 1_000_000,
                ...(expiresAt === undefined ? {} : { cacheExpiresAt: iso(expiresAt) }),
                at: iso(expiresAt === undefined ? now - 60_000 : expiresAt - agent.ttl),
              },
            };
          });
          data.participants = [...data.participants, ...members];
          listener.call(this, new MessageEvent("message", { data: JSON.stringify(data) }));
        },
        options,
      );
    }
  };
})();
