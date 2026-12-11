/* global window, Response, MessageEvent */
// 截图用的测试替身：成员栏里的访客，看房主在成员右键菜单里管理访客（续期、也让他进别的房间、移出、暂停 Agent）。
//   pnpm screenshot --url {url} --init-script scripts/fixtures/guest-members.js --action side:members
// 在房间快照里补上几个凭邀请进来的成员：
// - alice：访客，还剩 5 小时，也在 # design；
// - bob：访客，还剩 40 分钟（期限标黄）；bob-codex：bob 带入的 Agent；
// - cloud-claude：房主接入的远端 Agent，已暂停；
// - carol：访客，已到期（离线）；dave：访客，已被移除（离线）。
// 替身也接住 /api/guests 下的接口：查他在哪些房间按上面写的回，续期、加房间、移出、暂停只记在
// window.__guestCalls 里、回成功，不改快照。
(() => {
  const now = Date.now();
  const iso = (msFromNow) => new Date(now + msFromNow).toISOString();
  const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const HOUR = 3600_000;
  const guests = [
    {
      n: 1,
      name: "alice",
      status: "online",
      access: { expiresAt: iso(5 * HOUR) },
      also: ["design"],
    },
    { n: 2, name: "bob", status: "online", access: { expiresAt: iso(40 * 60_000) } },
    {
      n: 3,
      name: "bob-codex",
      type: "agent",
      provider: "codex",
      status: "online",
      access: { expiresAt: iso(40 * 60_000), sponsorName: "bob" },
    },
    {
      n: 4,
      name: "cloud-claude",
      type: "agent",
      provider: "claude",
      status: "offline",
      access: { expiresAt: null, remote: true, paused: true },
    },
    { n: 5, name: "carol", status: "offline", access: { expiresAt: iso(-2 * HOUR), ended: true } },
    {
      n: 6,
      name: "dave",
      status: "offline",
      access: { expiresAt: iso(3 * HOUR), ended: true, revoked: true },
    },
  ];
  const session = (guest) => uuid(90_000 + guest.n);
  let currentRoom = "general";

  window.__guestCalls = [];
  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = String(typeof input === "string" ? input : input.url);
    const match = /\/api\/guests\/([^/?]+)(\/[^?]*)?/.exec(url);
    if (!match) return nativeFetch(input, init);
    const method = (init?.method ?? "GET").toUpperCase();
    const json = (body) =>
      new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
    const guest = guests.find((item) => session(item) === match[1]);
    if (method === "GET" && match[2] === "/rooms" && guest) {
      const person = !guest.access.sponsorName && !guest.access.remote;
      const grant = (roomId, n) => ({
        roomId,
        sessionId: n === 0 ? session(guest) : uuid(91_000 + guest.n * 10 + n),
        expiresAt: guest.access.expiresAt,
        allowAgents: true,
        showTrace: true,
        state: guest.access.revoked ? "revoked" : guest.access.ended ? "expired" : "active",
      });
      return json({
        username: guest.name,
        person,
        rooms: [currentRoom, ...(guest.also ?? [])].map(grant),
      });
    }
    window.__guestCalls.push({ method, url, body: init?.body ? JSON.parse(init.body) : undefined });
    return json({ session: {} });
  };

  const NativeWebSocket = window.WebSocket;
  window.WebSocket = class extends NativeWebSocket {
    addEventListener(type, listener, options) {
      if (type !== "message") return super.addEventListener(type, listener, options);
      return super.addEventListener(
        type,
        (event) => {
          const data = JSON.parse(event.data);
          if (data.type !== "room.snapshot") return listener.call(this, event);
          currentRoom = data.self.roomId;
          const members = guests.map((guest) => ({
            id: uuid(80_000 + guest.n),
            roomId: currentRoom,
            username: guest.name,
            type: guest.type ?? "human",
            status: guest.status,
            ...(guest.provider ? { provider: guest.provider } : {}),
            joinedAt: iso(-26 * HOUR),
            lastSeenAt: iso(-5_000),
            access: { kind: "guest", sessionId: session(guest), ...guest.access },
          }));
          data.participants = [...data.participants, ...members];
          listener.call(this, new MessageEvent("message", { data: JSON.stringify(data) }));
        },
        options,
      );
    }
  };
})();
