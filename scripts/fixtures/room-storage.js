/* global window, location, URL, URLSearchParams, Response, setTimeout */
// 截图用的测试替身：房间设置里的「消息保留」和设置 →「这台电脑」里的「数据占用」。
// 沙箱里 /api/local/* 是关的；和 local-agents.js 一起加载（那边假装页面开在 Server 所在电脑上）：
//   pnpm screenshot --url $SANDBOX_URL --room zai --init-script scripts/fixtures/local-agents.js \
//     --init-script scripts/fixtures/room-storage.js --action 'click:button[aria-label^="管理房间"]'
// 数字取自真实数据目录（2026-12-05）：build 4832 条、附件 685 MB；zai 是飞书群房间，863 条里 749 条是群里同步来的。
//   ?storage=full    build 的附件快满了（950 MB / 1 GB）
//   ?retention=30    打开时 zai 已经设成「保留 30 天 · 只删群里同步来的」，带上次自动删除
// 没改过设置的房间按默认值「保留 30 天 · 全部消息」，都是升级前就有的房间：7 天后才开始清理
// 改保留设置、预览、删除都只改页面里的数，删除 800 毫秒后成功。
(() => {
  const params = new URLSearchParams(location.search);
  const MB = 1024 * 1024;
  const day = 86_400_000;
  const quota = 1024 * MB;
  const rooms = {
    build: {
      messages: 4832,
      passiveMessages: 0,
      textBytes: 7.9 * MB,
      attachments: 2268,
      attachmentBytes: params.get("storage") === "full" ? 950 * MB : 685 * MB,
      oldestAt: new Date(Date.now() - 32 * day).toISOString(),
      group: false,
    },
    zai: {
      messages: 863,
      passiveMessages: 749,
      textBytes: 1.4 * MB,
      attachments: 262,
      attachmentBytes: 160 * MB,
      oldestAt: new Date(Date.now() - 3 * day).toISOString(),
      group: true,
    },
  };
  const retentions = {};
  if (params.get("retention") === "30") retentions.zai = { days: 30, scope: "passive" };
  const lastRuns =
    params.get("retention") === "30"
      ? { zai: { at: new Date(Date.now() - 6 * 3_600_000).toISOString(), messages: 128 } }
      : {};
  const fallback = {
    messages: 120,
    passiveMessages: 0,
    textBytes: 0.2 * MB,
    attachments: 3,
    attachmentBytes: 2 * MB,
    oldestAt: new Date(Date.now() - 12 * day).toISOString(),
    group: false,
  };
  const of = (roomId) => rooms[roomId] ?? fallback;
  const defaults = () => ({ days: 30, scope: "all" });
  const graceUntil = new Date(Date.now() + 7 * day).toISOString();
  const storage = (roomId) => {
    const room = of(roomId);
    const custom = retentions[roomId];
    return {
      roomId,
      retention: custom ?? defaults(room),
      custom: Boolean(custom),
      defaultRetention: defaults(room),
      groupSync: room.group,
      messages: room.messages,
      passiveMessages: room.passiveMessages,
      textBytes: Math.round(room.textBytes),
      attachments: room.attachments,
      attachmentBytes: Math.round(room.attachmentBytes),
      attachmentQuotaBytes: quota,
      oldestAt: room.oldestAt,
      ...(lastRuns[roomId] ? { lastRun: lastRuns[roomId] } : {}),
      ...(custom ? {} : { startsAt: graceUntil }),
    };
  };
  /** 越早的越少：按天数粗算会删多少 */
  const preview = (roomId, days, scope) => {
    const room = of(roomId);
    const age = Math.max(1, (Date.now() - Date.parse(room.oldestAt)) / day);
    const share = days >= age ? 0 : Math.min(0.9, (age - days) / age);
    const pool = scope === "passive" ? room.passiveMessages : room.messages;
    const messages = Math.round(pool * share);
    return {
      before: new Date(Date.now() - days * day).toISOString(),
      messages,
      attachments: Math.round(room.attachments * share * (scope === "passive" ? 0.4 : 1)),
      attachmentBytes: Math.round(room.attachmentBytes * share * (scope === "passive" ? 0.4 : 1)),
      textBytes: Math.round(room.textBytes * share),
      skipped: messages ? 3 : 0,
    };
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
    const method = (init.method ?? "GET").toUpperCase();
    const body = () => JSON.parse(String(init.body ?? "{}"));
    const match = url.match(
      /^\/api\/local\/rooms\/([^/]+)\/(storage|retention|prune-preview|prune)$/,
    );
    if (match) {
      const roomId = decodeURIComponent(match[1]);
      const action = match[2];
      if (action === "storage") return json(storage(roomId));
      if (action === "retention") {
        const input = body();
        if (input.reset) delete retentions[roomId];
        else retentions[roomId] = { days: input.days, scope: input.scope };
        return json(storage(roomId));
      }
      if (action === "prune-preview") {
        const input = body();
        return json(preview(roomId, input.days, input.scope));
      }
      const input = body();
      const result = preview(roomId, input.days, input.scope);
      return new Promise((resolve) =>
        setTimeout(() => {
          const room = of(roomId);
          room.messages -= result.messages;
          room.attachments -= result.attachments;
          room.attachmentBytes -= result.attachmentBytes;
          room.textBytes -= result.textBytes;
          resolve(json({ ...result, freedBytes: result.attachmentBytes + result.textBytes * 3 }));
        }, 800),
      );
    }
    if (url === "/api/local/storage" && method === "GET") {
      return json({
        dir: "/Users/rd/Coding/ai-hive/apps/server/data",
        database: { bytes: 119 * MB, freeBytes: 0 },
        attachments: { bytes: 977 * MB, files: 2983 },
        logs: { bytes: 51 * MB },
        other: { bytes: 4.4 * MB },
        total: Math.round((119 + 977 + 51 + 4.4) * MB),
        rooms: [
          { id: "build", name: "build", messages: 4832, attachmentBytes: 685 * MB },
          {
            id: "zai",
            name: "【内部】Z.AI 移动端工作组",
            messages: 863,
            attachmentBytes: 160 * MB,
          },
          { id: "cloud-browser", name: "ZBot", messages: 2216, attachmentBytes: 54 * MB },
          { id: "DevGo", name: "Dev", messages: 478, attachmentBytes: 53 * MB },
          { id: "bot", name: "bot优化项对齐", messages: 219, attachmentBytes: 52 * MB },
          { id: "zwork", name: "zwork", messages: 678, attachmentBytes: 35 * MB },
        ],
      });
    }
    return original(input, init);
  };
})();
