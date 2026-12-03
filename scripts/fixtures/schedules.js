/* global window, location, URL, URLSearchParams, Response */
// 截图用的测试替身：左侧「定时任务」入口上的计数和面板里的列表。沙箱里定时任务到点不发，
// 也就造不出「没有正常完成」的，这里拦截 GET /api/schedules，换成一组假的。
// 用法：
//   pnpm screenshot --url "$SANDBOX_URL/?schedules=attention" --init-script scripts/fixtures/schedules.js
// ?schedules=pending    3 个待执行（默认）
// ?schedules=attention  3 个待执行，加上 1 个已错过、1 个没能发出（入口上另标黄色的 2）
// ?schedules=many       120 个待执行、2 个没有正常完成：看三位数写成 99+ 时挤不挤
// ?schedules=none       一个都没有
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
  const sets = {
    none: () => [],
    pending: () => pending(3),
    attention: () => [...pending(3), ...attention()],
    many: () => [...pending(120), ...attention()],
  };
  const schedules = (sets[mode] ?? sets.pending)();
  try {
    window.localStorage.removeItem("superhive.schedules-seen-at");
  } catch {
    // 拿不到 localStorage 就算了：入口上只是不另标黄色
  }
  const original = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href);
    const method = (init.method ?? "GET").toUpperCase();
    if (url.pathname === "/api/schedules" && method === "GET") {
      return new Response(JSON.stringify({ schedules, invocations: [], onlineInvocationIds: [] }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    return original(input, init);
  };
})();
