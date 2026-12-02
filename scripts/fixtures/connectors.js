/* global window, location, URL, URLSearchParams, Response, setTimeout, structuredClone */
// 截图用的测试替身：连接器面板里的邮箱。沙箱里邮箱连接器是关的（不连真实邮箱），这里拦截 /api/mail。
// 用法：
//   pnpm screenshot --url "$SANDBOX_URL/?mail=many" --init-script scripts/fixtures/connectors.js \
//     --action 'click:button[aria-label^="连接器"]'
// ?mail=none   一个都没连（默认）
// ?mail=one    连了一个 QQ 邮箱，正常
// ?mail=many   五个：三家都有，一个授权码失效、一个断线重连中、一个刚连上还在连接，地址和房间名很长，
//              一个开给所有房间、一个不提醒；侧栏「连接器」上带 1 个问题计数
// ?mail=off    Server 用 HIVE_MAIL=0 关掉了
// 改提醒、可用房间、断开、更新授权码都在页面里改替身数据，不发到 Server；连接请求 900 毫秒后成功。
(() => {
  const mode = new URLSearchParams(location.search).get("mail") ?? "none";
  const now = Date.now();
  const at = (minutes) => new Date(now - minutes * 60_000).toISOString();
  const room = (id, name = id) => ({ id, name });
  const base = (id, patch) => ({
    id,
    channel: "qqmail",
    address: "rd@qq.com",
    roomId: "build",
    roomName: "build",
    rooms: [room("build")],
    allRooms: false,
    ownerName: "rd",
    notify: "all",
    status: "connected",
    createdAt: at(60 * 24 * 3),
    ...patch,
  });
  const sets = {
    none: [],
    off: [],
    one: [base("11111111-1111-4111-8111-111111111111", { lastMailAt: at(12) })],
    many: [
      base("11111111-1111-4111-8111-111111111111", {
        lastMailAt: at(12),
        rooms: [room("build"), room("ops"), room("release-2026-q4", "发版排期与回归（2026 Q4）")],
      }),
      base("22222222-2222-4222-8222-222222222222", {
        channel: "gmail",
        address: "rongding.superhive.product.long-address@gmail.com",
        roomId: "general",
        roomName: "general",
        allRooms: true,
        rooms: [room("general")],
        status: "error",
        detail: "邮箱登录失败：授权码不对或已失效",
        detailText: { key: "error.mail.authFailed" },
        lastMailAt: at(60 * 26),
      }),
      base("33333333-3333-4333-8333-333333333333", {
        channel: "neteasemail",
        address: "ops-alerts@163.com",
        roomId: "ops",
        roomName: "ops",
        rooms: [room("ops")],
        notify: "off",
        status: "error",
        detail: "和邮箱的连接断了（ETIMEDOUT），正在重连",
        detailText: { key: "error.mail.disconnected", params: { error: "ETIMEDOUT" } },
      }),
      base("44444444-4444-4444-8444-444444444444", {
        address: "billing@foxmail.com",
        status: "connecting",
        createdAt: at(1),
      }),
      base("55555555-5555-4555-8555-555555555555", {
        channel: "neteasemail",
        address: "rd@126.com",
        lastMailAt: at(60 * 5),
      }),
    ],
  };
  let mailboxes = structuredClone(sets[mode] ?? sets.none);
  const json = (body, status = 200) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    );
  const original = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href);
    const method = (init.method ?? "GET").toUpperCase();
    if (url.pathname === "/api/mail" && method === "GET")
      return json({ enabled: mode !== "off", mailboxes });
    const connect = /^\/api\/rooms\/([^/]+)\/mail$/u.exec(url.pathname);
    if (connect && method === "POST") {
      const body = JSON.parse(String(init.body ?? "{}"));
      await new Promise((resolve) => setTimeout(resolve, 900));
      const created = base(
        `99999999-9999-4999-8999-${String(mailboxes.length).padStart(12, "0")}`,
        {
          channel: body.channel,
          address: body.address,
          roomId: decodeURIComponent(connect[1]),
          roomName: decodeURIComponent(connect[1]),
          rooms: [room(decodeURIComponent(connect[1]))],
          createdAt: new Date().toISOString(),
        },
      );
      mailboxes = [...mailboxes.filter((item) => item.address !== created.address), created];
      return json(created, 201);
    }
    const one = /^\/api\/mail\/([^/]+)(\/reconnect)?$/u.exec(url.pathname);
    if (one) {
      const id = decodeURIComponent(one[1]);
      if (method === "DELETE") {
        mailboxes = mailboxes.filter((item) => item.id !== id);
        return json({ ok: true });
      }
      const patch = one[2] ? { status: "connecting" } : JSON.parse(String(init.body ?? "{}"));
      mailboxes = mailboxes.map((item) =>
        item.id === id
          ? {
              ...item,
              ...patch,
              ...(patch.rooms ? { rooms: patch.rooms.map((roomId) => room(roomId)) } : {}),
            }
          : item,
      );
      return json(mailboxes.find((item) => item.id === id));
    }
    return original(input, init);
  };
})();
