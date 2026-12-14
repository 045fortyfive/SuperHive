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
// 收件箱未读和「全部标为已读」：rd@qq.com 有 1,286 封未读，rd@126.com 没有未读、Agent 42 分钟前标过 37 封（有「撤销这次」），
// 其他连着的每个 3 封。标记、撤销在页面里改替身数据，1.2 秒后完成。再加：
// &unread=marked   rd@qq.com 3 分钟前刚全部标过
// &unread=partial  第一次「全部标为已读」标到 600 封时断了（写明停在哪、给「接着标」）
// &unread=fail     rd@qq.com 数不出未读（邮箱服务器没响应）
// &unread=undo-partial  rd@qq.com 刚全部标过，第一次「撤销这次」改回 600 封时断了（「没撤完」、给「接着撤销」）
(() => {
  const params = new URLSearchParams(location.search);
  const mode = params.get("mail") ?? "none";
  const unreadMode = params.get("unread") ?? "";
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
  const QQ = "11111111-1111-4111-8111-111111111111";
  const counts = new Map([
    [
      QQ,
      unreadMode === "marked" || unreadMode === "undo-partial"
        ? { unread: 0, upTo: 48_210, lastMark: { seen: true, done: 1286, at: at(3) } }
        : { unread: 1286, upTo: 48_210 },
    ],
    [
      "55555555-5555-4555-8555-555555555555",
      {
        unread: 0,
        upTo: 0,
        lastMark: { seen: true, done: 37, at: at(42), agent: "rd-mini-claude2" },
      },
    ],
  ]);
  let partialOnce = unreadMode === "partial";
  let undoPartialOnce = unreadMode === "undo-partial";
  const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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
    const flags = /^\/api\/mail\/([^/]+)\/(unread|mark)$/u.exec(url.pathname);
    if (flags) {
      const id = decodeURIComponent(flags[1]);
      const address = mailboxes.find((item) => item.id === id)?.address ?? "";
      const count = counts.get(id) ?? { unread: 3, upTo: 900 };
      counts.set(id, count);
      if (flags[2] === "unread") {
        await later(400);
        if (unreadMode === "fail" && id === QQ)
          return json({ error: "邮箱服务器没响应（ETIMEDOUT）", code: "MAIL_UNAVAILABLE" }, 502);
        return json({ validity: "7", ...count });
      }
      const body = JSON.parse(String(init.body ?? "{}"));
      await later(1200);
      if (body.undo) {
        const last = count.lastMark;
        if (undoPartialOnce) {
          undoPartialOnce = false;
          count.unread += 600;
          count.undone = 600;
          count.lastMark = {
            ...last,
            done: last.done - 600,
            at: new Date().toISOString(),
            undoStopped: true,
          };
          return json({
            mailbox: address,
            validity: "7",
            seen: false,
            total: last.done,
            done: 600,
            stoppedAt: "47321",
            error: { key: "error.mail.markRefused" },
          });
        }
        // 接着上次没撤完的：封数连上前面的
        const previous = count.undone ?? 0;
        count.unread += last.done;
        delete count.lastMark;
        delete count.undone;
        return json({
          mailbox: address,
          validity: "7",
          seen: false,
          total: previous + last.done,
          done: previous + last.done,
          ...(previous ? { previous } : {}),
        });
      }
      if (partialOnce) {
        partialOnce = false;
        const total = count.unread;
        count.unread -= 600;
        count.lastMark = { seen: true, done: 600, at: new Date().toISOString() };
        count.unfinished = true;
        return json({
          mailbox: address,
          validity: "7",
          seen: true,
          total,
          done: 600,
          stoppedAt: "47321",
          error: {
            key: "error.mail.markStopped",
            params: { error: "Connection not available" },
          },
        });
      }
      // 接着上次没标完的：封数连上前面的（和服务端一样算同一次）
      const previous = count.unfinished ? count.lastMark.done : 0;
      const done = previous + count.unread;
      count.unread = 0;
      count.unfinished = false;
      count.lastMark = { seen: true, done, at: new Date().toISOString() };
      return json({
        mailbox: address,
        validity: "7",
        seen: true,
        total: done,
        done,
        ...(previous ? { previous } : {}),
        unread: 0,
      });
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
