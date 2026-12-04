/* global window, location, URL, URLSearchParams, Response */
// 截图用的测试替身：左侧「定时任务」入口上的计数和面板里的列表。沙箱里定时任务到点不发，
// 也就造不出「没有正常完成」的，这里拦截 GET /api/schedules，换成一组假的。
// 用法：
//   pnpm screenshot --url "$SANDBOX_URL/?schedules=attention" --init-script scripts/fixtures/schedules.js
// ?schedules=pending    3 个待执行（默认）
// ?schedules=attention  3 个待执行，加上 1 个已错过、1 个没能发出（入口上另标黄色的 2）
// ?schedules=paused     3 个待执行，加上「已暂停」一组：一个每小时的周期（能恢复）、一个原定时间已经过了的
//                       一次性（恢复不了，只给「取消」；放在 general 房间，顺便看只剩暂停项的房间 tab 不带数字）
// ?schedules=many       120 个待执行、2 个没有正常完成：看三位数写成 99+ 时挤不挤
// ?schedules=none       一个都没有
// 面板里点「暂停」「恢复」「取消」：这里照样改内存里那一条的状态（暂停、恢复不弹确认，取消会弹），
// 看点了以后的样子；刷新页面就回到初始状态。恢复的规则照服务端的来：周期任务按原来的时间格子排到
// 下一个点（不是「现在 + 间隔」），一次性任务原定时间过了就拒绝；拒绝时带 text（{key, params}），
// 网页按当前语言渲染，英文界面里报错也是英文。
// 「上次打开面板的时间」存在 localStorage，这里清掉，失败、错过的都算新的。
(() => {
  const mode = new URLSearchParams(location.search).get("schedules") ?? "pending";
  const now = Date.now();
  const at = (minutes) => new Date(now + minutes * 60_000).toISOString();
  let sequence = 0;
  const schedule = (patch) => {
    sequence++;
    const id = `5c4ed01e-0000-4000-8000-${String(sequence).padStart(12, "0")}`;
    return {
      id,
      roomId: "build",
      agentId: "00000000-0000-4000-8000-00000000c1a2",
      agentName: "rd-claude",
      requesterId: "00000000-0000-4000-8000-000000000001",
      requesterName: "rd",
      originMessageId: `5c4ed01e-0000-4000-9000-${String(sequence).padStart(12, "0")}`,
      originSeq: 100 + sequence,
      task: `检查第 ${sequence} 件事的进度，有变化就在房间里说一声`,
      runAt: at(15 * sequence),
      timeZone: "Asia/Shanghai",
      status: "scheduled",
      createdAt: at(-60),
      updatedAt: at(-60),
      ...patch,
    };
  };
  const pending = (count) => Array.from({ length: count }, () => schedule({}));
  const attention = () => [
    schedule({ status: "missed", runAt: at(-30), updatedAt: at(-2), detail: "Server 没在运行" }),
    schedule({ status: "failed", runAt: at(-12), updatedAt: at(-1), detail: "房间已归档" }),
  ];
  const paused = () => [
    schedule({
      task: "巡检徐嘉鸿的 MR：有新评论就跟进，没有就只回 NO_REPLY",
      runAt: at(-20),
      status: "paused",
      updatedAt: at(-3),
      detail: "rd 暂停了",
      everyMinutes: 60,
      until: at(9 * 60 + 44),
      seriesId: "5c4ed01e-0000-4000-a000-0000000000e1",
      occurrence: 7,
    }),
    // 原定时间已经过了的一次性：恢复不了，左栏写「原定时间已过」，只给「取消」
    schedule({
      roomId: "general",
      task: "提醒 rd 看一下 0.7.1 的发版清单",
      runAt: at(-600),
      status: "paused",
      updatedAt: at(-50),
      detail: "rd 暂停了",
    }),
  ];
  const sets = {
    none: () => [],
    pending: () => pending(3),
    attention: () => [...pending(3), ...attention()],
    paused: () => [...pending(3), ...paused()],
    many: () => [...pending(120), ...attention()],
  };
  const schedules = (sets[mode] ?? sets.pending)();
  try {
    window.localStorage.removeItem("superhive.schedules-seen-at");
  } catch {
    // 拿不到 localStorage 就算了：入口上只是不另标黄色
  }
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  const original = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href);
    const method = (init.method ?? "GET").toUpperCase();
    if (url.pathname === "/api/schedules" && method === "GET") {
      return json({ schedules, invocations: [], onlineInvocationIds: [] });
    }
    const action = /^\/api\/schedules\/[^/]+\/(cancel|pause|resume)$/.exec(url.pathname);
    if (action && method === "POST") {
      const id = decodeURIComponent(url.pathname.split("/")[3]);
      const item = schedules.find((entry) => entry.id === id);
      const local = (iso) =>
        new Date(iso).toLocaleString("zh-CN", {
          timeZone: "Asia/Shanghai",
          month: "long",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        });
      // 和服务端的 hiveErrorBody 一个样子：error 是中文，text 给网页按语言渲染
      const refuse = (code, zh, key, params) =>
        json({ error: zh, code, text: { key, ...(params ? { params } : {}) } }, 409);
      const ended = (what) =>
        refuse(
          "SCHEDULE_NOT_PENDING",
          `这个定时任务已经${what}，不能再操作。`,
          "error.schedule.ended",
        );
      if (!item) return json({ error: "这个房间里没有这个定时任务。" }, 404);
      if (action[1] === "cancel") {
        if (item.status !== "scheduled" && item.status !== "paused") return ended("结束");
        item.status = "cancelled";
        item.detail = "rd 取消了";
        item.cancelledBy = "rd";
      } else if (action[1] === "pause") {
        if (item.status === "fired" || item.status === "firing")
          return refuse(
            "SCHEDULE_NOT_PENDING",
            "已经到点发出了；要停止这次执行，请在任务面板里停止对应的调用。",
            "error.schedule.alreadyFired",
          );
        if (item.status !== "scheduled") return ended(item.status === "paused" ? "在暂停" : "结束");
        item.status = "paused";
        item.detail = "rd 暂停了";
      } else {
        if (item.status !== "paused")
          return refuse(
            "SCHEDULE_NOT_PAUSED",
            "这个定时任务没有在暂停。",
            "error.schedule.notPaused",
          );
        if (item.everyMinutes) {
          // 按原来的时间格子排到下一个点；结束时间过了就拒绝
          const step = item.everyMinutes * 60_000;
          let next = new Date(item.runAt).getTime();
          while (next <= Date.now()) next += step;
          if (next > new Date(item.until).getTime())
            return refuse(
              "SCHEDULE_SERIES_ENDED",
              `结束时间（${local(item.until)}）已经过了，这个周期不能再恢复；可以取消它。`,
              "error.schedule.seriesEnded",
              {
                time: {
                  key: "schedule.time",
                  params: { time: local(item.until), timeZone: "Asia/Shanghai" },
                },
              },
            );
          item.runAt = new Date(next).toISOString();
        } else if (new Date(item.runAt).getTime() <= Date.now()) {
          return refuse(
            "SCHEDULE_TIME_PASSED",
            `原定时间（${local(item.runAt)}）已经过了，不能原地恢复；可以取消它，再让 Agent 重新登记一个时间。`,
            "error.schedule.timePassed",
            {
              time: {
                key: "schedule.time",
                params: { time: local(item.runAt), timeZone: "Asia/Shanghai" },
              },
            },
          );
        }
        item.status = "scheduled";
        item.detail = undefined;
      }
      item.updatedAt = new Date().toISOString();
      return json({ schedule: item });
    }
    return original(input, init);
  };
})();
