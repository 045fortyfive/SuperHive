/* global window, location, URL, URLSearchParams, Response, setTimeout */
// 截图用的测试替身：彻底删除房间。沙箱里 /api/local/* 是关的，房间列表里也未必有归档的房间。
// 用法（和 local-agents.js 一起加载，那边管本机会话和 Agent 列表）：
//   pnpm screenshot --url $SANDBOX_URL --init-script scripts/fixtures/local-agents.js \
//     --init-script scripts/fixtures/room-delete.js --action click:.room-archived-toggle \
//     --action 'click:button[aria-label="管理房间 旧版官网改版（2026 Q3 冻结）"]' --action 'click:.room-dialog-secondary .btn-tone-danger'
// 房间列表里补两个已归档的房间（一个名字很长、记录很多，一个空的），拦截删除预览和删除：
//   ?preview=full（默认）各项都有，任务没结束、群要解绑、IM 改发、任务目录转交和解除登记、邮箱改不提醒和断开都写出来
//   ?preview=empty 空房间    ?preview=error 预览失败    ?preview=slow 一直在统计
// 删除请求 600 毫秒后成功，返回各删了多少（页面随后从列表里拿掉这个房间）。
(() => {
  const archivedAt = new Date(Date.now() - 3 * 86_400_000).toISOString();
  const rooms = [
    {
      id: "old-site",
      name: "旧版官网改版（2026 Q3 冻结）",
      createdAt: archivedAt,
      archivedAt,
      lastActivityAt: archivedAt,
      onlineCount: 0,
      latestSeq: 1832,
      leadMode: "auto",
      workspace: "/Users/rd/Coding/old-site",
    },
    {
      id: "scratch",
      name: "scratch",
      createdAt: archivedAt,
      archivedAt,
      onlineCount: 0,
      latestSeq: 0,
      leadMode: "auto",
    },
  ];
  const mode = new URLSearchParams(location.search).get("preview") ?? "full";
  const zero = {
    messages: 0,
    attachments: 0,
    invocations: 0,
    whiteboard: 0,
    todos: 0,
    schedules: 0,
    members: 0,
    invites: 0,
    imGroups: 0,
  };
  const previews = {
    full: {
      counts: {
        messages: 1832,
        attachments: 46,
        invocations: 318,
        whiteboard: 27,
        todos: 9,
        schedules: 2,
        members: 16,
        invites: 3,
        imGroups: 1,
      },
      active: 2,
      worktrees: { moved: 3, released: 1, movedTo: { id: "build", name: "build" } },
      imConnections: { count: 1, movedTo: { id: "general", name: "general" } },
      mailboxes: {
        unlinked: 2,
        notifyOff: ["rd@qq.com"],
        disconnected: ["old-site-feedback@163.com"],
      },
    },
    empty: {
      counts: zero,
      active: 0,
      worktrees: { moved: 0, released: 0 },
      imConnections: { count: 0 },
    },
  };
  const json = (body, status = 200) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    );
  const deleted = new Set();
  const original = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href);
    const method = (init.method ?? "GET").toUpperCase();
    if (url.pathname === "/api/rooms" && method === "GET") {
      const response = await original(input, init);
      if (!response.ok) return response;
      const payload = await response.json();
      const extra = rooms.filter(
        (room) => !deleted.has(room.id) && !payload.rooms.some((item) => item.id === room.id),
      );
      return json({ ...payload, rooms: [...payload.rooms, ...extra] });
    }
    const match = /^\/api\/local\/rooms\/([^/]+)\/(delete-preview|delete)$/u.exec(url.pathname);
    if (!match) return original(input, init);
    const roomId = decodeURIComponent(match[1]);
    if (match[2] === "delete-preview") {
      if (mode === "slow") return new Promise(() => undefined);
      if (mode === "error")
        return json(
          { code: "ROOM_NOT_ARCHIVED", error: "先归档这个房间，再从「已归档」里删除。" },
          409,
        );
      return json(roomId === "scratch" ? previews.empty : (previews[mode] ?? previews.full));
    }
    await new Promise((resolve) => setTimeout(resolve, 600));
    deleted.add(roomId);
    const counts = roomId === "scratch" ? zero : previews.full.counts;
    return json({
      deleted: { ...counts, files: counts.attachments, worktreesMoved: 3, worktreesReleased: 1 },
    });
  };
})();
